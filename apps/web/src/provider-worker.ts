import { sourceEndpoint } from '@mediamanager/host-core/source-endpoint';
import type { DownloadDescription } from '@mediamanager/host-core/source-runtime';
import type { ScopedStorage, SourceFetch } from '@mediamanager/plugin-sdk';
import { providerChannel, type ProviderHttpRequest, type ProviderStart } from './provider-channel';

function restrict(target: object, key: string, value?: unknown) {
  for (let current: object | null = target; current; current = Object.getPrototypeOf(current)) {
    const descriptor = Object.getOwnPropertyDescriptor(current, key);
    if (!descriptor) continue;
    if (!descriptor.configurable && !descriptor.writable) {
      if (Reflect.get(target, key) !== value) throw Error('Cannot restrict provider environment');
    } else Object.defineProperty(current, key, { value, writable: false, configurable: false });
  }
}

function installServices(call: ReturnType<typeof providerChannel>['call']) {
  const storage: ScopedStorage = {
    get: key => call('get', key), set: (key, value) => call('set', key, value),
    delete: key => call('delete', key), listKeys: () => call('listKeys'),
  };
  const originals = new WeakMap<Response, { id: number; body: Response['body']; finish(): void }>();
  let serial = 0;
  const scopedFetch: SourceFetch = async (input, init) => {
    const request = new Request(input, init);
    const signal = init?.signal ?? request.signal;
    if (signal.aborted) throw Error('aborted');
    const id = ++serial;
    const body = request.body ? typeof init?.body === 'string' ? init.body : await request.arrayBuffer() : undefined;
    if (signal.aborted) throw Error('aborted');
    const cancel = () => call('abort', id).catch(() => {});
    const finish = () => signal.removeEventListener('abort', cancel);
    signal.addEventListener('abort', cancel, { once: true });
    try {
      const options: ProviderHttpRequest = { url: request.url, method: request.method, headers: Array.from(request.headers),
        body, redirect: request.redirect, keepalive: request.keepalive, timeoutMs: init?.timeoutMs };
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

  // Remove ambient storage, network and sibling-worker access before the first
  // instruction of a provider executes. Its private port is never installed globally.
  for (const key of ['indexedDB', 'caches', 'WebSocket', 'WebSocketStream', 'WebTransport', 'EventSource',
    'XMLHttpRequest', 'Worker', 'SharedWorker', 'BroadcastChannel', 'importScripts', 'postMessage', 'close']) {
    restrict(globalThis, key);
  }
  for (const key of ['storage', 'storageBuckets', 'locks', 'serviceWorker', 'credentials']) restrict(navigator, key);
  restrict(globalThis, 'fetch', scopedFetch);
  return { storage: Object.freeze(storage), takeOriginalBody };
}

self.onmessage = ({ data: { port, program } }: MessageEvent<ProviderStart>) => {
  self.onmessage = null;
  const stop = self.close.bind(self);
  const channel = providerChannel(port, async (method, args) => (await ready)(method, args), stop);
  const { storage, takeOriginalBody } = installServices(channel.call);
  const ready: Promise<(method: string, args: unknown[]) => Promise<unknown>> =
    import(/* @vite-ignore */ program).then(provider => {
      const source = sourceEndpoint(provider, storage, takeOriginalBody, (bytes: Uint8Array) => bytes);
      return async (method: string, args: unknown[]) => {
        if (method !== 'effect') return source(method, args);
        const [name, params, info] = args as [string, unknown[], object | undefined];
        const context = info && { ...info, storage, fetch: globalThis.fetch };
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
