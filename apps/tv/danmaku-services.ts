import { fromBase64, toBase64 } from '@exodus/bytes/base64.js';
import type { ScopedStorage } from '@mediamanager/plugin-sdk';

const replyLimit = 32 * 1024 * 1024;
type Reader = ReadableStreamDefaultReader<Uint8Array>;
interface Request { controller: AbortController; reader?: Reader; bytes: number; timeout: ReturnType<typeof setTimeout> }

export function commentServices(storage: ScopedStorage, fetchText: typeof fetch, sha256: (bytes: Uint8Array<ArrayBuffer>) => Promise<ArrayBuffer>) {
  const requests = new Map<number, Request>();
  const timers = new Map<number, () => void>();
  function abort(id: number) {
    const request = requests.get(id);
    if (request) {
      requests.delete(id);
      clearTimeout(request.timeout);
      request.controller.abort();
      void request.reader?.cancel().catch(() => {});
    }
  }
  async function service(method: string, args: unknown[]) {
    const [arg, value, options] = args;
    switch (method) {
      case 'get': return storage.get(String(arg));
      case 'set': return storage.set(String(arg), String(value));
      case 'delete': return storage.delete(String(arg));
      case 'listKeys': return storage.listKeys();
      case 'digest':
        if (arg !== 'SHA-256') throw new Error('unsupported');
        return toBase64(new Uint8Array(await sha256(fromBase64(String(value)))));
      case 'timer': return new Promise<void>(resolve => {
        const id = Number(arg);
        const timer = setTimeout(() => { timers.delete(id); resolve(); }, Math.min(120000, Math.max(0, Number(value))));
        timers.set(id, () => { clearTimeout(timer); timers.delete(id); resolve(); });
      });
      case 'clearTimer': return timers.get(Number(arg))?.();
      case 'abort': return abort(Number(arg));
      case 'fetch': {
        const id = Number(arg), url = new URL(String(value));
        if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password || requests.size >= 4) throw new Error('address');
        const init = options as { method?: string; headers: [string, string][]; body?: string; redirect?: RequestRedirect };
        const request: Request = { controller: new AbortController(), bytes: 0, timeout: setTimeout(() => abort(id), 20000) };
        requests.set(id, request);
        try {
          const response = await fetchText(url.href, { method: init.method, headers: init.headers, body: init.body,
            redirect: init.redirect ?? 'error', credentials: 'omit', signal: request.controller.signal });
          if (Number(response.headers.get('content-length')) > replyLimit || !response.body) throw new Error('size');
          request.reader = response.body.getReader();
          return { status: response.status, headers: Array.from(response.headers.entries()) };
        } catch (error) { abort(id); throw error; }
      }
      case 'read': {
        const id = Number(arg), request = requests.get(id);
        if (!request?.reader) throw new Error('request');
        try {
          const chunk = await request.reader.read();
          if (chunk.done) {
            clearTimeout(request.timeout); requests.delete(id); request.reader.releaseLock();
            return null;
          }
          request.bytes += chunk.value.byteLength;
          if (request.bytes > replyLimit) throw new Error('size');
          return toBase64(chunk.value);
        } catch (error) { abort(id); throw error; }
      }
      default: throw new Error('unsupported');
    }
  }
  return { service, dispose() {
    for (const id of requests.keys()) abort(id);
    for (const cancel of timers.values()) cancel();
  } };
}
