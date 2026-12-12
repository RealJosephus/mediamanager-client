import type { SourceAccess } from '@mediamanager/host-core/source-runtime';
import { fromBase64, toBase64 } from '@exodus/bytes/base64.js';
import type { SourceFetch } from '@mediamanager/plugin-sdk';

const chunkSize = 64 * 1024;
const commentLimit = 32 * 1024 * 1024;
const redirects = new Set([301, 302, 303, 307, 308]);
const forbiddenHeader = /^(?:host|cookie2?|set-cookie|connection|content-length|transfer-encoding|upgrade|te|trailer|proxy-.*|sec-.*)$/i;

interface FetchOptions {
  sessionCookies?: Readonly<Record<string, string>>;
  method?: string; headers: [string, string][]; body?: string; binary?: string;
  redirect?: RequestRedirect; timeoutMs?: number;
}

/** Recheck redirects in the host, before sending credentials or request bytes to a destination. */
async function fetchAuthorized(transport: SourceFetch, url: URL, init: RequestInit,
  redirect: RequestRedirect, authorize: SourceAccess['authorize'], cookies?: FetchOptions['sessionCookies']) {
  const headers = new Headers(init.headers);
  for (const [name] of headers.entries()) if (forbiddenHeader.test(name)) throw new Error('forbidden');
  if (!authorize(url, headers, false, cookies)) throw new Error('forbidden');
  if (cookies) {
    headers.set('cookie', Object.entries(cookies).map(([name, value]) => name + '=' + value).join('; '));
    redirect = 'error';
  }
  const delivery = redirect === 'follow' && init.method === 'GET' && init.body == null && authorize(url, headers, true);
  for (let count = 0; ; count++) {
    const response = await transport(url.href, { ...init, headers, redirect: 'manual' });
    const location = response.headers.get('location');
    if (!redirects.has(response.status) || redirect === 'manual' || (!location && redirect === 'follow')) return { response, redirected: count > 0 };
    await response.body?.cancel();
    if (!location || redirect !== 'follow' || count >= (delivery ? 4 : 10)) throw new Error('request');
    const next = new URL(location, url);
    if (!['https:', 'http:'].includes(next.protocol) || next.username || next.password || next.hash
      || (url.protocol === 'https:' && next.protocol !== 'https:') || (!delivery && !authorize(next))) throw new Error('forbidden');
    if ((response.status === 303 && init.method !== 'HEAD') || ([301, 302].includes(response.status) && init.method === 'POST')) {
      init = { ...init, method: 'GET', body: undefined };
      headers.delete('content-type');
    }
    if (delivery || url.origin !== next.origin) {
      if (init.body != null) throw new Error('forbidden');
      for (const [name] of Array.from(headers.entries())) if (!['accept', 'accept-language'].includes(name)) headers.delete(name);
    }
    url = next;
  }
}

interface Transfer {
  controller: AbortController;
  timer?: ReturnType<typeof setTimeout>;
  reader?: ReadableStreamDefaultReader<Uint8Array>;
  remainder?: Uint8Array;
  reading?: boolean;
  bytes: number;
  timeoutMs: number;
}

/** Transfer IDs are private to one VM. Only a read requested by the consumer pulls bytes. */
export function pluginHttp(transport: SourceFetch, authorize?: SourceAccess['authorize'], bounded = !authorize) {
  const transfers = new Map<number, Transfer>();
  const limit = bounded ? commentLimit : Infinity;
  function abort(id: number) {
    const item = transfers.get(id);
    if (!item) return;
    transfers.delete(id);
    clearTimeout(item.timer);
    item.controller.abort();
    void item.reader?.cancel().catch(() => {});
  }
  function arm(id: number, item: Transfer) {
    clearTimeout(item.timer);
    item.timer = setTimeout(() => abort(id), item.timeoutMs);
  }
  async function read(id: number) {
    const item = transfers.get(id);
    if (!item?.reader || item.reading) throw new Error('request');
    item.reading = true;
    arm(id, item);
    try {
      let bytes = item.remainder;
      if (!bytes) {
        const chunk = await item.reader.read();
        if (item.controller.signal.aborted) throw new Error('aborted');
        if (chunk.done) {
          transfers.delete(id);
          clearTimeout(item.timer);
          item.reader.releaseLock();
          return null;
        }
        bytes = chunk.value;
        item.bytes += bytes.byteLength;
        if (item.bytes > limit) throw new Error('size');
      }
      item.remainder = bytes.byteLength > chunkSize ? bytes.subarray(chunkSize) : undefined;
      return bytes.subarray(0, chunkSize);
    } catch (error) { abort(id); throw error; }
    finally { item.reading = false; }
  }
  async function service(method: string, args: unknown[]) {
    const [arg, address, options] = args;
    const id = Number(arg);
    if (!Number.isSafeInteger(id) || id < 1) throw new Error('request');
    if (method === 'abort') return abort(id);
    if (method === 'read') {
      const bytes = await read(id);
      return bytes === null ? null : toBase64(bytes);
    }
    if (method !== 'fetch') throw new Error('unsupported');
    const url = new URL(String(address));
    if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password) throw new Error('address');
    if (transfers.has(id) || transfers.size >= (bounded ? 4 : 32)) throw new Error('request');
    const opts = options as FetchOptions;
    const item: Transfer = { controller: new AbortController(), bytes: 0,
      timeoutMs: Math.max(1, Math.min(Number(opts.timeoutMs) || 20000, 15 * 60_000)) };
    transfers.set(id, item);
    arm(id, item);
    try {
      const init: RequestInit = { method: opts.method?.toUpperCase() ?? 'GET', headers: opts.headers,
        body: opts.binary !== undefined ? fromBase64(opts.binary) : opts.body, credentials: 'omit',
        cache: 'no-store', referrerPolicy: 'no-referrer', signal: item.controller.signal };
      const { response, redirected } = authorize
        ? await fetchAuthorized(transport, url, init, opts.redirect ?? 'follow', authorize, opts.sessionCookies)
        : { response: await transport(url.href, { ...init, redirect: opts.redirect ?? 'error' }), redirected: false };
      if (item.controller.signal.aborted) { await response.body?.cancel(); throw new Error('aborted'); }
      if (Number(response.headers.get('content-length')) > limit && init.method !== 'HEAD') throw new Error('size');
      const hasBody = init.method !== 'HEAD' && ![204, 205, 304].includes(response.status) && response.body !== null;
      const empty = !hasBody || response.headers.get('content-length') === '0';
      if (empty) {
        clearTimeout(item.timer); transfers.delete(id);
        await response.body?.cancel();
      } else item.reader = response.body!.getReader();
      return { status: response.status, statusText: response.statusText, url: response.url || url.href,
        redirected: redirected || response.redirected, hasBody, empty,
        headers: Array.from(response.headers.entries()).filter(([name]) => !/^set-cookie2?$/i.test(name)) };
    } catch (error) { abort(id); throw error; }
  }
  return { service, read, abort, dispose() { for (const id of transfers.keys()) abort(id); } };
}
