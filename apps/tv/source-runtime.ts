import { fromBase64 } from '@exodus/bytes/base64.js';
import { buildDiscoveredSourcePlugins, type RawPluginModuleExports } from '@mediamanager/host-core';
import { validatePluginManifest, type PluginManifest, type SourceDeviceSignIn, type SourceDownloadRequest,
  type SourcePluginConnectContext, type SourcePluginFieldValues, type SourceSession } from '@mediamanager/plugin-sdk';
import { openProgram, type PluginInstance, type TVPluginHost, type TVProgram } from './plugin-program.ts';
import { attachResponseBody } from './plugin-response.ts';
import { sourceMembers } from './source-members.ts';

interface SessionDescription { values: Record<string, unknown>; methods: string[]; disposable: boolean }
interface DownloadDescription extends ResponseInit { url: string; redirected: boolean; empty?: boolean; native?: number }

function connectionAddress(manifest: PluginManifest, values: SourcePluginFieldValues, context: SourcePluginConnectContext) {
  if (context.address) return context.address;
  if (typeof values.address === 'string' && values.address.trim()) return values.address.trim();
  for (const section of manifest.uiSchema?.sections ?? []) for (const field of section.fields) {
    const value = values[field.id];
    if (field.format === 'url' && typeof value === 'string' && value.trim()) return value.trim();
  }
}

function disposer(instance: PluginInstance, disposable: boolean) {
  if (!disposable) return instance.close;
  let retiring: Promise<void> | undefined;
  return () => {
    if (instance.lifetime.aborted) return instance.close();
    if (!retiring) {
      const deadline = setTimeout(() => { void instance.close(); }, 20_000);
      retiring = instance.call('dispose').catch(() => {}).finally(() => clearTimeout(deadline)).then(instance.close);
    }
    return retiring;
  };
}

function downloadResponse(instance: PluginInstance, operation: number, meta: DownloadDescription, signal: AbortSignal) {
  const response = new Response(null, meta);
  Object.defineProperties(response, { url: { value: meta.url }, redirected: { value: meta.redirected } });
  let finished = false;
  let controller: ReadableStreamDefaultController<Uint8Array>;
  function finish(cancel: boolean) {
    if (finished) return;
    finished = true;
    signal.removeEventListener('abort', abort);
    instance.lifetime.removeEventListener('abort', abort);
    if (cancel && meta.native !== undefined) instance.http.abort(meta.native);
    void instance.call('finishDownload', operation, cancel).catch(() => {});
  }
  function abort() { controller?.error(new Error('aborted')); finish(true); }
  if (signal.aborted || instance.lifetime.aborted) { finish(true); throw new Error('aborted'); }
  if (meta.empty) { finish(false); return attachResponseBody(response, null); }
  signal.addEventListener('abort', abort);
  instance.lifetime.addEventListener('abort', abort);
  const body = new ReadableStream<Uint8Array>({
    start(c) { controller = c; },
    async pull(c) {
      try {
        // Ordinary authorized downloads stay in the host. A provider-transformed body uses bounded messages.
        let chunk;
        if (meta.native !== undefined) chunk = await instance.http.read(meta.native);
        else {
          const encoded = await instance.call<string | null>('readDownload', operation);
          chunk = encoded === null ? null : fromBase64(encoded);
        }
        if (finished) return;
        if (chunk === null) { c.close(); finish(false); }
        else c.enqueue(chunk);
      } catch (error) { finish(true); throw error; }
    },
    cancel() { finish(true); },
  }, { highWaterMark: 0 });
  return attachResponseBody(response, body);
}

function sessionClient(instance: PluginInstance, primary: string | undefined, authorize: (url: URL) => boolean) {
  let serial = 0;
  async function withSignal<T>(signal: AbortSignal | undefined, run: (operation: number) => Promise<T>) {
    if (!signal) return run(0);
    if (signal.aborted) throw new Error('aborted');
    const operation = ++serial;
    const abort = () => { void instance.call('abortOperation', operation).catch(() => {}); };
    signal.addEventListener('abort', abort);
    try { return await run(operation); }
    finally { signal.removeEventListener('abort', abort); }
  }
  function session({ methods, values, disposable }: SessionDescription): SourceSession {
    if (!Array.isArray(methods) || !methods.includes('signOut') || typeof values.serverId !== 'string'
      || typeof values.serverName !== 'string' || typeof values.playable !== 'boolean') throw new Error('response');
    if (values.address !== undefined && (typeof values.address !== 'string' || !authorize(new URL(values.address)))) throw new Error('address');
    for (const address of [values.websocketUrl, (values.realtime as SourceSession['realtime'])?.url]) {
      if (address === undefined) continue;
      const url = new URL(String(address));
      if (!['ws:', 'wss:'].includes(url.protocol) || url.username || url.password) throw new Error('address');
      url.protocol = url.protocol === 'ws:' ? 'http:' : 'https:';
      // Servers can publish their socket beside their HTTP API mount.
      if (!(primary && url.origin === new URL(primary).origin) && !authorize(url)) throw new Error('address');
    }
    function invoke<T>(name: string, args: unknown[], operation = 0): Promise<T> {
      // Boxing preserves undefined/defaulted parameters across the JSON array boundary.
      return instance.call('invoke', operation, name, args.map(value => value === undefined ? [] : [value]));
    }
    const dispose = disposer(instance, disposable);
    const proxy: Record<string, unknown> = { dispose, address: primary };
    for (const [name, kind] of Object.entries(sourceMembers)) {
      if (kind === 'value') {
        if (Object.hasOwn(values, name)) proxy[name] = values[name];
      } else if (methods.includes(name)) {
        if (name === 'openDownload') {
          proxy[name] = (itemId: string, versionId: string, { resume, signal }: SourceDownloadRequest) =>
            withSignal(signal, async operation => {
              const meta = await invoke<DownloadDescription>(name, [itemId, versionId, { resume }], operation);
              return downloadResponse(instance, operation, meta, signal);
            });
        } else if (name === 'readDanmakuSidecar') {
          proxy[name] = (itemId: string, signal?: AbortSignal) =>
            withSignal(signal, operation => invoke(name, [itemId], operation));
        } else if (name === 'signOut') {
          proxy[name] = () => invoke(name, []).finally(dispose);
        } else proxy[name] = (...args: unknown[]) => invoke(name, args);
      }
    }
    return proxy as unknown as SourceSession;
  }
  return { session, poll: (signal: AbortSignal) => withSignal(signal, async operation => {
    const next = await instance.call<SessionDescription | undefined>('poll', operation);
    return next && session(next);
  }) };
}

export function tvSources(programs: readonly TVProgram[], host: TVPluginHost) {
  const active = new Set<PluginInstance>();
  let closed = false;
  function module(program: TVProgram, manifest: PluginManifest): RawPluginModuleExports {
    async function start<T>(values: SourcePluginFieldValues, context: SourcePluginConnectContext,
      run: (instance: PluginInstance, client: ReturnType<typeof sessionClient>, info: object) => Promise<T>) {
      if (closed || context.signal?.aborted) throw new Error('closed');
      const primary = connectionAddress(manifest, values, context);
      const origins = new Set(manifest.networkOrigins);
      const base = primary ? new URL(primary) : undefined;
      if (base && (!['https:', 'http:'].includes(base.protocol) || base.username || base.password || base.search || base.hash)) throw new Error('address');
      const prefix = base?.pathname.replace(/\/+$/, '');
      const inSlot = (url: URL) => base?.origin === url.origin && (url.pathname === prefix || url.pathname.startsWith(prefix + '/'));
      const authorize = (url: URL) => ['https:', 'http:'].includes(url.protocol) && !url.username && !url.password
        && (inSlot(url) || origins.has(url.origin));
      const scopedFetch = context.fetch;
      const transport: typeof fetch = scopedFetch ? (input, init) => {
        const url = new URL(String(input));
        return (inSlot(url) ? scopedFetch : host.fetch)(url.href, init);
      } : host.fetch;
      const instance = openProgram({ ...host, fetch: transport }, program, context.storage, authorize);
      const abort = () => { void instance.call('abortActivation').catch(() => {}).then(instance.close); };
      context.signal?.addEventListener('abort', abort);
      active.add(instance);
      const forget = () => active.delete(instance);
      instance.lifetime.addEventListener('abort', () => { void instance.close().then(forget, forget); });
      const { deviceId, appVersion, locale } = context;
      try {
        const result = await run(instance, sessionClient(instance, primary, authorize), { deviceId, appVersion, locale, address: primary });
        if (closed || context.signal?.aborted) throw new Error('closed');
        return result;
      }
      catch (error) { await instance.close(); throw error; }
      finally { context.signal?.removeEventListener('abort', abort); }
    }
    return {
      connectSource: (values, context) => start(values, context, async (vm, client, info) =>
        client.session(await vm.call('connect', values, info))),
      restoreSource: context => start({}, context, async (vm, client, info) => client.session(await vm.call('restore', {}, info))),
      beginDeviceSignIn: (values, context) => start(values, context, async (vm, client, info) => {
        const { code, verificationUrl, expiresAtMs, pollIntervalMs, disposable } =
          await vm.call<SourceDeviceSignIn & { disposable: boolean }>('pair', values, info);
        const dispose = disposer(vm, disposable);
        let transferred = false;
        return { code, verificationUrl, expiresAtMs, pollIntervalMs,
          dispose() { if (!transferred) return dispose(); },
          async poll(signal) {
            try {
              const session = await client.poll(signal);
              transferred = !!session;
              return session;
            } catch (error) { await dispose(); throw error; }
          } };
      }),
    };
  }
  const raw = programs.flatMap(program => {
    const checked = validatePluginManifest(program.manifest);
    return checked.valid && checked.manifest.slot === 'source'
      ? [{ manifest: checked.manifest, loadModule: async () => module(program, checked.manifest) }] : [];
  });
  return { plugins: buildDiscoveredSourcePlugins(raw, { availableHostCapabilities: new Set(['rawHttpHeaders', 'crossSourceSyncHub']) }),
    async close() { closed = true; await Promise.all(Array.from(active, vm => vm.close())); } };
}
