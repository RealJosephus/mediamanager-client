import { fromBase64 } from '@exodus/bytes/base64.js';
import { buildDiscoveredSourcePlugins } from '@mediamanager/host-core';
import { isolatedSourceModule, type SourceInstance, type DownloadDescription } from '@mediamanager/host-core/source-runtime';
import { validatePluginManifest } from '@mediamanager/plugin-sdk';
import { openProgram, type PluginInstance, type TVPluginHost, type TVProgram } from './plugin-program.ts';
import { attachResponseBody } from './plugin-response.ts';
import { tvCapabilities } from './plugin-capabilities.ts';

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

export function tvSources(programs: readonly TVProgram[], host: TVPluginHost) {
  const active = new Set<SourceInstance>();
  let closed = false;
  const owner = {
    closed: () => closed,
    retain(instance: SourceInstance) {
      active.add(instance);
      const forget = () => active.delete(instance);
      instance.lifetime.addEventListener('abort', () => { void instance.close().then(forget, forget); });
    },
  };
  const raw = programs.flatMap(program => {
    const checked = validatePluginManifest(program.manifest);
    if (!checked.valid || checked.manifest.slot !== 'source') return [];
    const module = isolatedSourceModule(checked.manifest, ({ authorize, inSlot }, context) => {
      const scopedFetch = context.fetch;
      const agent = checked.manifest.nativeApiUserAgent;
      const transport: typeof fetch = (input, init) => {
        const url = new URL(String(input));
        const send = scopedFetch && inSlot(url) ? scopedFetch : host.fetch;
        // pluginHttp has validated plugin-provided headers. Do not tag delivery redirects.
        if (!agent || !authorize(url)) return send(url.href, init);
        const headers = new Headers(init?.headers);
        headers.set('user-agent', agent);
        return send(url.href, { ...init, headers });
      };
      const instance = openProgram({ ...host, fetch: transport }, program, context.storage, authorize);
      return { ...instance, download: (operation, meta, signal) => downloadResponse(instance, operation, meta, signal) };
    }, owner);
    return [{ manifest: checked.manifest, loadModule: async () => module }];
  });
  return { plugins: buildDiscoveredSourcePlugins(raw, { availableHostCapabilities: tvCapabilities('source') }),
    async close() { closed = true; await Promise.all(Array.from(active, vm => vm.close())); } };
}
