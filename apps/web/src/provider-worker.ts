import { requestBody } from './request-body';
import { workerDigest } from './worker-digest';
import { sourceEndpoint } from '@mediamanager/host-core/source-endpoint';
import type { DownloadDescription } from '@mediamanager/host-core/source-runtime';
import { providerStorage, restrictProvider } from './provider-environment';
import type { SourceFetch } from '@mediamanager/plugin-sdk';
import { providerChannel, type ProviderHttpRequest, type ProviderStart } from './provider-channel';

function installServices(call: ReturnType<typeof providerChannel>['call']) {
  const originals = new WeakMap<Response, { id: number; body: Response['body']; finish(): void }>();
  let serial = 0;
  const scopedFetch: SourceFetch = async (input, init) => {
    const request = new Request(input, init);
    const signal = init?.signal ?? request.signal;
    if (signal.aborted) throw Error('aborted');
    const id = ++serial;
    const body = await requestBody(request, init);
    if (signal.aborted) throw Error('aborted');
    const cancel = () => call('abort', id).catch(() => {});
    const finish = () => signal.removeEventListener('abort', cancel);
    signal.addEventListener('abort', cancel, { once: true });
    try {
      const options: ProviderHttpRequest = { url: request.url, method: request.method, headers: Array.from(request.headers),
        body, redirect: request.redirect, keepalive: request.keepalive, timeoutMs: init?.timeoutMs, sessionCookies: init?.sessionCookies };
      const meta = await call<DownloadDescription>('fetch', id, options);
      if (signal.aborted) throw Error('aborted');
      if (meta.empty) finish();
      const stream = meta.empty ? null : new ReadableStream<Uint8Array<ArrayBuffer>>({
        async pull(controller) {
          try {
            const bytes = await call<Uint8Array<ArrayBuffer> | null>('read', id);
            if (signal.aborted) throw Error('aborted');
            if (bytes === null) { finish(); controller.close(); }
            else controller.enqueue(bytes);
          } catch (error) { finish(); throw error; }
        },
        async cancel() { finish(); await cancel(); },
      }, { highWaterMark: 0 });
      const response = new Response(stream, meta);
      Object.defineProperties(response, { url: { value: meta.url }, redirected: { value: meta.redirected } });
      if (stream) originals.set(response, { id, finish, body: response.body });
      return response;
    } catch (error) { finish(); throw error; }
  };
  function takeOriginalBody(response: Response) {
    const original = originals.get(response);
    if (!original || !response.body || original.body !== response.body || response.bodyUsed || response.body.locked) return;
    originals.delete(response);
    const reader = response.body.getReader();
    return { id: original.id, finish() { original.finish(); reader.releaseLock(); } };
  }

  restrictProvider(scopedFetch);
  return { storage: providerStorage(call), takeOriginalBody };
}

self.onmessage = ({ data: { port, program, canExtract } }: MessageEvent<ProviderStart>) => {
  self.onmessage = null;
  const stop = self.close.bind(self);
  const channel = providerChannel(port, async (method, args) => (await ready)(method, args), stop);
  const { storage, takeOriginalBody } = installServices(channel.call);
  const ready: Promise<(method: string, args: unknown[]) => Promise<unknown>> =
    import(/* @vite-ignore */ program).then(provider => {
      const source = sourceEndpoint(provider, storage, takeOriginalBody, (bytes: Uint8Array) => bytes, workerDigest,
        canExtract ? (url: string) => channel.call<Record<string, unknown>>('extract', url) : undefined);
      return async (method: string, args: unknown[]) => {
        if (method !== 'effect') return source(method, args);
        const [name, params, info] = args as [string, unknown[], object | undefined];
        const context = info && { ...info, storage, sha256: workerDigest, fetch: globalThis.fetch };
        switch (name) {
          case 'findDanmakuMatches': case 'fetchDanmakuComments':
            return provider[name](params[0], context, ...params.slice(1));
          case 'describeVideoMask': case 'listVideoShaderPasses':
            return provider[name](params[0], context);
          case 'filterDanmakuComments': case 'listPlaybackFilters': case 'detectPlaybackCrop':
            return provider[name](...params);
          default: throw Error('unsupported');
        }
      };
    });
  void ready.catch(() => {});
};
