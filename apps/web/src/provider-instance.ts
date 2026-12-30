import type { DownloadDescription, SourceAccess, SourceInstance } from '@mediamanager/host-core/source-runtime';
import type { SourceFetch, SourcePluginConnectContext } from '@mediamanager/plugin-sdk';
import { providerChannel, type ProviderHttpRequest, type ProviderHttpResponse, type ProviderRequest } from './provider-channel.ts';

interface Transfer {
  controller: AbortController;
  timeout: number;
  timer?: ReturnType<typeof setTimeout>;
  body?: ReadableStreamDefaultReader<Uint8Array>;
}

function discard(response: Response) {
  // A tee or a host transport may finish releasing the body asynchronously.
  void response.body?.cancel().catch(() => {});
}

function openResponse(pending: Promise<Response>, signal: AbortSignal) {
  return new Promise<Response>((resolve, reject) => {
    const abort = () => reject(Error('aborted'));
    if (signal.aborted) abort();
    else signal.addEventListener('abort', abort, { once: true });
    pending.then(response => {
      signal.removeEventListener('abort', abort);
      if (signal.aborted) discard(response);
      else resolve(response);
    }, error => {
      signal.removeEventListener('abort', abort);
      reject(error);
    });
  });
}

export function providerRequests(access: SourceAccess, context?: Pick<SourcePluginConnectContext, 'fetch'>) {
  const transfers = new Map<number, Transfer>();
  function abort(id: number, expected?: Transfer) {
    const item = transfers.get(id);
    if (!item || expected && item !== expected) return;
    transfers.delete(id);
    clearTimeout(item.timer);
    item.controller.abort();
    if (item.body) {
      void item.body.cancel().catch(() => {});
      item.body.releaseLock();
    }
  }
  function arm(id: number, item: Transfer) {
    clearTimeout(item.timer);
    item.timer = setTimeout(() => abort(id, item), item.timeout);
  }
  async function start(id: number, options: ProviderHttpRequest) {
    const url = new URL(options.url);
    if (!Number.isSafeInteger(id) || id < 1 || transfers.has(id) || transfers.size >= 32) {
      throw Error('forbidden');
    }
    const headers = new Headers(options.headers);
    if (!access.authorize(url, headers, false, options.sessionCookies) || (options.sessionCookies && !context?.fetch)) throw Error('forbidden');
    // A media route may direct a credential-free HEAD probe to the delivery origin.
    // Browsers handle cross-origin redirects internally. Only opt in to forwarding
    // transient headers that the package explicitly grants to its delivery service.
    const delivery = options.method === 'GET' && options.body == null && access.authorize(url, headers, true);
    const follow = !options.sessionCookies && options.redirect === 'follow' && (delivery || (options.method === 'HEAD' && !headers.keys().next().value));
    const transport: SourceFetch = context?.fetch ?? fetch;
    const timeout = Math.min(900000, Math.max(1, Number(options.timeoutMs) || 20000));
    const item: Transfer = { controller: new AbortController(), timeout };
    transfers.set(id, item);
    arm(id, item);
    try {
      const pending = transport(url.href, { method: options.method, body: options.body, headers,
        keepalive: options.keepalive, credentials: 'omit', referrerPolicy: 'no-referrer', cache: 'no-store',
        redirect: follow ? 'follow' : 'error', signal: item.controller.signal, timeoutMs: timeout, sessionCookies: options.sessionCookies });
      const response = await openResponse(pending, item.controller.signal);
      if (item.controller.signal.aborted) { discard(response); throw Error('aborted'); }
      if (response.redirected && (!follow || (url.protocol === 'https:' && !response.url.startsWith('https://')))) {
        discard(response);
        throw Error('forbidden');
      }
      // Some engines expose an empty ReadableStream for HEAD and null-body
      // statuses. Response rejects any non-null body when reconstructed for a 204.
      const empty = options.method === 'HEAD' || [204, 205, 304].includes(response.status)
        || !response.body || response.headers.get('content-length') === '0';
      const meta: ProviderHttpResponse = { status: response.status, statusText: response.statusText, url: response.url,
        redirected: response.redirected, headers: Array.from(response.headers), empty };
      if (empty) {
        clearTimeout(item.timer);
        transfers.delete(id);
        if (response.body) { item.controller.abort(); discard(response); }
      } else {
        item.body = response.body!.getReader();
        arm(id, item);
        // Drain a small fixed-length body in this worker. This avoids a port
        // round trip per network chunk while preserving cancellation and EOF.
        const length = options.bufferResponseBytes;
        if (typeof length === 'number' && Number.isSafeInteger(length) && length > 0 && length <= 2 * 1024 * 1024 &&
          options.method === 'GET' && response.status === 200 && response.headers.get('Content-Length') === String(length) &&
          (response.headers.get('Content-Encoding') ?? 'identity').toLowerCase() === 'identity' && !response.headers.has('Content-Range')) {
          const bytes = new Uint8Array(length);
          let offset = 0;
          for (;;) {
            const chunk = await read(id, item);
            if (chunk === null) break;
            if (chunk.byteLength > length - offset) throw Error('response');
            bytes.set(chunk, offset);
            offset += chunk.byteLength;
          }
          if (offset !== length) throw Error('response');
          meta.bufferedBody = bytes;
        }
      }
      return meta;
    } catch (error) { abort(id, item); throw error; }
  }
  async function read(id: number, expected?: Transfer) {
    const item = transfers.get(id);
    if (!item?.body || expected && item !== expected) throw Error('closed');
    arm(id, item);
    try {
      const result = await item.body.read();
      if (item.controller.signal.aborted) throw Error('aborted');
      if (!result.done) return result.value;
      clearTimeout(item.timer);
      transfers.delete(id);
      item.body.releaseLock();
      return null;
    } catch (error) { abort(id, item); throw error; }
  }
  return { start, read, abort, close() { for (const id of transfers.keys()) abort(id); } };
}

export function openProvider(program: string, access: SourceAccess, context?: SourcePluginConnectContext,
  extract?: (url: string, signal: AbortSignal) => Promise<Record<string, unknown>>): SourceInstance {
  let extracting = false;
  const lifetime = new AbortController();
  const control = new MessageChannel(), wire = new MessageChannel();
  const http = providerRequests(access, context);
  const writes = new Set<Promise<void>>();
  let closing: Promise<void> | undefined;
  async function service(method: string, args: unknown[]) {
    const [key, value] = args;
    if (method === 'fetch') return http.start(Number(key), value as ProviderHttpRequest);
    if (method === 'read') return http.read(Number(key));
    if (method === 'abort') return http.abort(Number(key));
    if (!context) throw Error('forbidden');
    const storage = context.storage;
    if (method === 'listKeys') return storage.listKeys();
    if (typeof key !== 'string') throw Error('forbidden');
    if (method === 'extract') {
      if (!extract || extracting || lifetime.signal.aborted || key.length > 8192) throw Error('forbidden');
      const target = new URL(key);
      if (!access.authorize(target)) throw Error('forbidden');
      extracting = true;
      try { return await extract(target.href, lifetime.signal); }
      finally { extracting = false; }
    }
    if (method === 'get') return storage.get(key);
    const write = method === 'delete' ? storage.delete(key)
      : method === 'set' && typeof value === 'string' ? storage.set(key, value) : undefined;
    if (!write) throw Error('unsupported');
    writes.add(write);
    try { await write; } finally { writes.delete(write); }
  }
  const { call, close: disconnect } = providerChannel(wire.port1, service, close);
  function close() {
    if (closing) return closing;
    closing = Promise.allSettled([...writes]).then(() => {});
    disconnect();
    lifetime.abort();
    http.close();
    control.port1.postMessage('close');
    control.port1.close();
    return closing;
  }
  control.port1.onmessage = close;
  self.postMessage({ providerPort: wire.port2, lifetimePort: control.port2, program, canExtract: !!extract } satisfies ProviderRequest,
    { transfer: [wire.port2, control.port2] });

  function download(operation: number, meta: DownloadDescription, signal: AbortSignal) {
    let finished = false;
    let controller: ReadableStreamDefaultController<Uint8Array<ArrayBuffer>>;
    function finish(cancel: boolean) {
      if (finished) return;
      finished = true;
      signal.removeEventListener('abort', abort);
      lifetime.signal.removeEventListener('abort', abort);
      if (cancel && meta.native !== undefined) http.abort(meta.native);
      void call('finishDownload', operation, cancel).catch(() => {});
    }
    function abort() { controller?.error(Error('aborted')); finish(true); }
    if (signal.aborted || lifetime.signal.aborted) { finish(true); throw Error('aborted'); }
    const body = meta.empty ? null : new ReadableStream<Uint8Array<ArrayBuffer>>({
      start(c) { controller = c; },
      async pull(c) {
        try {
          // Unmodified network streams go directly into the OPFS writer. Only transformed
          // downloads cross the provider port, one bounded chunk per pull.
          const chunk = meta.native !== undefined ? await http.read(meta.native)
            : await call<Uint8Array | null>('readDownload', operation);
          if (finished) return;
          if (chunk === null) { c.close(); finish(false); }
          else c.enqueue(chunk as Uint8Array<ArrayBuffer>);
        } catch (error) { finish(true); throw error; }
      },
      cancel() { finish(true); },
    }, { highWaterMark: 0 });
    if (meta.empty) finish(false);
    else {
      signal.addEventListener('abort', abort);
      lifetime.signal.addEventListener('abort', abort);
    }
    const response = new Response(body, meta);
    Object.defineProperties(response, { url: { value: meta.url }, redirected: { value: meta.redirected } });
    return response;
  }
  return { call, close, download, lifetime: lifetime.signal };
}
