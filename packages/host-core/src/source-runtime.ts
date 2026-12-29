import { isPluginHeader } from '@mediamanager/plugin-sdk';
import type { RawPluginModuleExports } from './index.ts';
import type { PluginManifest, SourceConnectionPage, SourceDeviceSignIn, SourceDownloadRequest,
  SourcePluginConnectContext, SourcePluginFieldValues, SourceSession } from '@mediamanager/plugin-sdk';
import { signalArguments, sourceMembers } from './source-members.ts';

interface SessionDescription { values: Record<string, unknown>; methods: string[]; disposable: boolean }
export interface DownloadDescription extends ResponseInit { url: string; redirected: boolean; empty?: boolean; native?: number }

export interface SourceInstance {
  lifetime: AbortSignal;
  call<T>(method: string, ...args: unknown[]): Promise<T>;
  close(): Promise<void>;
  download(operation: number, meta: DownloadDescription, signal: AbortSignal): Response;
}

export interface SourceAccess {
  primary?: string;
  inSlot(url: URL): boolean;
  authorize(url: URL, headers?: Headers, delivery?: boolean, cookies?: Readonly<Record<string, string>>): boolean;
}

export function connectionAddress(manifest: PluginManifest, values: SourcePluginFieldValues, context: Pick<SourcePluginConnectContext, 'address'> = {}) {
  if (context.address) return context.address;
  if (typeof values.address === 'string' && values.address.trim()) return values.address.trim();
  for (const section of manifest.uiSchema?.sections ?? []) for (const field of section.fields) {
    const value = values[field.id];
    if (field.format === 'url' && typeof value === 'string' && value.trim()) return value.trim();
  }
}

export function providerAccess(manifest: PluginManifest, values: SourcePluginFieldValues, context: Pick<SourcePluginConnectContext, 'address'> = {}): SourceAccess {
  const primary = connectionAddress(manifest, values, context);
  const origins = new Set(manifest.networkOrigins);
  const base = primary ? new URL(primary) : undefined;
  if (base && (!['https:', 'http:'].includes(base.protocol) || base.username || base.password || /[?#]/.test(base.href))) throw new Error('address');
  const prefix = base?.pathname.replace(/\/+$/, '');
  const inSlot = (url: URL) => base?.origin === url.origin && (url.pathname === prefix || url.pathname.startsWith(prefix + '/'));
  const allowed = new Set(['accept', 'accept-language', 'authorization', 'content-type', 'if-match', 'if-none-match',
    'if-modified-since', 'if-unmodified-since', 'range', 'if-range']);
  for (const name of manifest.requestHeaders ?? []) {
    if (isPluginHeader(name) && (name !== 'user-agent' || manifest.requiredHostCapabilities?.includes('rawHttpHeaders'))) allowed.add(name);
  }
  const authorize: SourceAccess['authorize'] = (url, headers, delivery = false, cookies) => {
    if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password || url.hash
      || !(base?.origin === url.origin ? inSlot(url) : origins.has(url.origin))) return false;
    if (headers) for (const [name] of headers.entries()) if (!allowed.has(name.toLowerCase())) return false;
    if (cookies !== undefined) {
      const rule = manifest.sessionCookies;
      if (!rule || delivery || manifest.slot !== 'source' || !manifest.requiredHostCapabilities?.includes('rawHttpHeaders')
        || url.protocol !== 'https:' || url.origin !== rule.origin || !origins.has(url.origin)
        || !cookies || typeof cookies !== 'object' || Array.isArray(cookies)) return false;
      const pairs = Object.entries(cookies);
      if (!pairs.length || pairs.length > 16 || !pairs.every(([name, value]) => /^[A-Za-z0-9_-]{1,64}$/.test(name)
        && rule.names.includes(name) && typeof value === 'string' && /^[\x21\x23-\x2b\x2d-\x3a\x3c-\x5b\x5d-\x7e]{1,4096}$/.test(value))) return false;
    }
    if (delivery) {
      const resource = url.origin + url.pathname;
      return url.protocol === 'https:' && origins.has(url.origin) && !!manifest.deliveryRedirects?.some(rule =>
        resource.startsWith(rule.prefix) && /^[a-zA-Z0-9_-]+$/.test(resource.slice(rule.prefix.length))
        && (!headers || Array.from(headers.keys()).every(name => name === 'accept' || name === 'accept-language'
          || (name.startsWith('x-') && rule.headers.includes(name)))));
    }
    return true;
  };
  return { primary, authorize, inSlot };
}

function disposer(instance: SourceInstance, disposable: boolean) {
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

function sessionClient(instance: SourceInstance, primary: string | undefined, authorize: (url: URL) => boolean) {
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
        const signalIndex = signalArguments[name];
        if (name === 'openDownload') {
          proxy[name] = (itemId: string, versionId: string, { resume, signal, mediaSourceId }: SourceDownloadRequest) =>
            withSignal(signal, async operation => {
              const meta = await invoke<DownloadDescription>(name, [itemId, versionId, { resume, mediaSourceId }], operation);
              return instance.download(operation, meta, signal);
            });
        } else if (signalIndex !== undefined) {
          proxy[name] = (...args: unknown[]) => withSignal(args[signalIndex] as AbortSignal | undefined,
            operation => invoke(name, args.slice(0, signalIndex), operation));
        } else if (name === 'performAdminAction' || name === 'performAccountAction') {
          proxy[name] = (id: string, inputs: unknown, baseline: unknown, context?: import('@mediamanager/plugin-sdk').SourceAdminOperation) =>
            withSignal(context?.signal, operation => invoke(name, [id, inputs, baseline, context?.id], operation));
        } else if (name === 'signOut') {
          proxy[name] = () => invoke(name, []).finally(dispose);
        } else proxy[name] = (...args: unknown[]) => invoke(name, args);
      }
    }
    return proxy as unknown as SourceSession;
  }
  const submit = (values: SourcePluginFieldValues, signal: AbortSignal) => withSignal(signal,
    operation => instance.call<SourceConnectionPage>('submitFlow', operation, null, values));
  const pollFlow = (signal: AbortSignal) => withSignal(signal,
    operation => instance.call<SourceConnectionPage>('pollFlow', operation));
  return { session, submit, pollFlow, poll: (signal: AbortSignal) => withSignal(signal, async operation => {
    const next = await instance.call<SessionDescription | undefined>('poll', operation);
    return next && session(next);
  }) };
}

export function isolatedSourceModule(manifest: PluginManifest,
  open: (access: SourceAccess, context: SourcePluginConnectContext) => SourceInstance,
  owner?: { closed(): boolean; retain(instance: SourceInstance): void }): RawPluginModuleExports {
  async function start<T>(values: SourcePluginFieldValues, context: SourcePluginConnectContext,
    run: (instance: SourceInstance, client: ReturnType<typeof sessionClient>, info: object) => Promise<T>) {
    if (owner?.closed() || context.signal?.aborted) throw new Error('closed');
    const access = providerAccess(manifest, values, context);
    const { primary, authorize } = access;
    const instance = open(access, context);
    const abort = () => { void instance.call('abortActivation').catch(() => {}).then(instance.close); };
    context.signal?.addEventListener('abort', abort);
    owner?.retain(instance);
    const { deviceId, appVersion, locale } = context;
    try {
      const result = await run(instance, sessionClient(instance, primary, authorize), { deviceId, appVersion, locale, address: primary,
        ...context.guideTopic && { guideTopic: context.guideTopic },
        ...context.supportsMatroskaWindows === true && { supportsMatroskaWindows: true },
        nativeApi: context.nativeApi === true && !!manifest.nativeApiUserAgent });
      if (owner?.closed() || context.signal?.aborted) throw new Error('closed');
      return result;
    }
    catch (error) { await instance.close(); throw error; }
    finally { context.signal?.removeEventListener('abort', abort); }
  }
  return {
    connectSource: (values, context) => start(values, context, async (vm, client, info) =>
      client.session(await vm.call('connect', values, info))),
    restoreSource: context => start({}, context, async (vm, client, info) => client.session(await vm.call('restore', {}, info))),
    beginConnectionFlow: context => start({}, context, async (vm, client, info) => {
      const { page, disposable, canPoll } = await vm.call<{
        page: SourceConnectionPage; disposable: boolean; canPoll: boolean }>('beginFlow', {}, info);
      return { page, dispose: disposer(vm, disposable), submit: client.submit, ...canPoll && { poll: client.pollFlow } };
    }),
    beginDeviceSignIn: (values, context) => start(values, context, async (vm, client, info) => {
      const { code, verificationUrl, qrUrl, expiresAtMs, pollIntervalMs, disposable } =
        await vm.call<SourceDeviceSignIn & { disposable: boolean }>('pair', values, info);
      const dispose = disposer(vm, disposable);
      let transferred = false;
      return { code, verificationUrl, qrUrl, expiresAtMs, pollIntervalMs,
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
