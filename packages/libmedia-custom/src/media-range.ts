/** Keep the status of an actual media response. The address, reason phrase
 * and response body must never become part of a playback diagnostic. */
export class MediaHttpError extends Error {
  readonly status: number;
  constructor(status: number) {
    super('media-http-' + status);
    this.status = status;
  }
  get refused() { return this.status === 401 || this.status === 403 || this.status === 429; }
}

export function checkMediaStatus(response: Response) {
  if (response.status < 400 || response.status >= 600) return;
  discardMedia(response);
  throw new MediaHttpError(response.status);
}

export function discardMedia(response: Response) {
  void response.body?.cancel().catch(() => undefined);
}

/** Transport implementations may resolve after a seek or ignore abort while
 * opening a request. Discard late bodies before they can select a route. */
export async function fetchMediaResponse(fetcher: typeof fetch, url: URL | string, init: RequestInit & { signal: AbortSignal }): Promise<Response> {
  const { signal } = init;
  signal.throwIfAborted();
  return awaitMedia(Promise.resolve(fetcher(url, init)), signal, discardMedia);
}

/** Unsubscribe one cursor without cancelling an operation shared with another. */
export function awaitMedia<T>(pending: Promise<T>, signal: AbortSignal, discard?: (result: T) => void): Promise<T> {
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason);
    if (signal.aborted) abort();
    else signal.addEventListener('abort', abort, { once: true });
    pending.then(result => {
      signal.removeEventListener('abort', abort);
      if (signal.aborted) discard?.(result);
      else resolve(result);
    }, reason => {
      signal.removeEventListener('abort', abort);
      reject(reason);
    });
  });
}

export function parseContentRange(header: string | null) {
  const parts = /^bytes (\d+)-(\d+)\/(\d+)$/iu.exec(header ?? '');
  if (!parts) return;
  const start = Number(parts[1]), end = Number(parts[2]), size = Number(parts[3]);
  if (![start, end, size].every(Number.isSafeInteger) || end < start || size <= end) return;
  return { start, end, size };
}

export interface MediaVersion {
  size: number;
  etag?: string | null;
  modified?: string;
}

function strongTag(tag?: string | null) {
  return tag && /^"[\x21\x23-\x7e\x80-\xff]*"$/u.test(tag) ? tag : undefined;
}

// Fetch combines duplicate fields. A comma inside a single quoted tag is
// valid, but two tags or dates cannot pin an edition across byte windows.
function validVersionFields(tag: string | null, date: string | null) {
  return (tag === null || !!strongTag(tag.startsWith('W/') ? tag.slice(2) : tag))
    && (date === null || Number.isFinite(Date.parse(date)) && new Date(date).toUTCString() === date);
}

export function rangeValidator(version?: MediaVersion) {
  return strongTag(version?.etag) ?? version?.modified;
}

function modificationDate(etag: string | null, date: string | null) {
  return date && !strongTag(etag) && Number.isFinite(Date.parse(date)) && new Date(date).toUTCString() === date
    ? date : undefined;
}

export function mediaVersion(size: number, headers: Headers): MediaVersion {
  const etag = headers.get('ETag');
  return { size, etag, modified: modificationDate(etag, headers.get('Last-Modified')) };
}

export function matchesMediaVersion(expected: MediaVersion, etag: string | null, date: string | null) {
  return validVersionFields(etag, date) && (expected.etag === undefined || expected.etag === etag)
    && (!('modified' in expected) || expected.modified === modificationDate(etag, date));
}

export function singleMediaBody(headers: Headers) {
  return (headers.get('Content-Encoding') ?? 'identity').toLowerCase() === 'identity'
    && !/(?:^|,)\s*multipart\//iu.test(headers.get('Content-Type') ?? '');
}

const transformHeaders = ['X-Stream-Raw-Bytes', 'X-Stream-Retained-Bytes', 'X-Stream-Stripped-Tracks',
  'X-Stream-Keep-Tracks', 'X-Stream-Window-Range', 'X-Stream-Window-Layout',
  'X-Stream-Source-ETag', 'X-Stream-Source-Last-Modified'];

export function originalMediaBytes(headers: Headers) {
  return singleMediaBody(headers) && validVersionFields(headers.get('ETag'), headers.get('Last-Modified'))
    && (headers.get('X-Stream-Stripped-Bytes') ?? '0') === '0'
    && !transformHeaders.some(name => headers.has(name));
}

export async function readMediaRange(response: Response, start: number, end: number, expected?: MediaVersion,
  received?: (bytes: number) => void, signal?: AbortSignal) {
  if (signal?.aborted) { discardMedia(response); signal.throwIfAborted(); }
  checkMediaStatus(response);
  const range = parseContentRange(response.headers.get('Content-Range'));
  const etag = response.headers.get('ETag');
  const date = response.headers.get('Last-Modified');
  const modified = modificationDate(etag, date);
  const length = response.headers.get('Content-Length');
  if (response.status !== 206 || !originalMediaBytes(response.headers)
    || !range || range.start !== start || range.end !== Math.min(end, range.size - 1)
    || (length !== null && (!/^\d+$/.test(length) || Number(length) !== range.end - range.start + 1))
    || (expected && (range.size !== expected.size || !matchesMediaVersion(expected, etag, date)))) {
    discardMedia(response);
    throw new Error('The media origin did not return the expected byte range');
  }
  const bytes = await boundedBody(response, range.end - range.start + 1, received, signal);
  if (bytes.length !== range.end - range.start + 1) throw new Error('The media byte range was incomplete');
  return { ...range, etag, modified, bytes };
}

export async function boundedBody(response: Response, maxBytes: number, received?: (bytes: number) => void, signal?: AbortSignal) {
  if (!response.body) throw new Error('The media response was empty');
  const reader = response.body.getReader();
  // Cancelling settles pending reads immediately. The transport's own
  // cleanup can take arbitrarily long and must not hold up the next cursor.
  let cancelled = false;
  const cancel = () => {
    if (cancelled) return;
    cancelled = true;
    void reader.cancel(signal?.reason).catch(() => undefined);
  };
  signal?.addEventListener('abort', cancel, { once: true });
  let bytes = new Uint8Array();
  let size = 0;
  try {
    signal?.throwIfAborted();
    if (!Number.isSafeInteger(maxBytes) || maxBytes < 0) throw new RangeError('Invalid media byte window');
    for (;;) {
      const next = await reader.read();
      signal?.throwIfAborted();
      if (next.done) break;
      if (!next.value.length) continue;
      received?.(next.value.length);
      signal?.throwIfAborted();
      if (next.value.length > maxBytes - size) throw new Error('The media response exceeded its byte window');
      // Copy before the next pull. Custom transports can reuse buffers, and
      // retaining every fragment would make memory depend on chunk count.
      const end = size + next.value.length;
      if (end > bytes.length) {
        const grown = new Uint8Array(Math.min(maxBytes, Math.max(end, 4096, bytes.length * 2)));
        grown.set(bytes);
        bytes = grown;
      }
      bytes.set(next.value, size);
      size = end;
    }
  } catch (error) {
    cancel();
    signal?.throwIfAborted();
    throw error;
  } finally {
    signal?.removeEventListener('abort', cancel);
    reader.releaseLock();
  }
  return bytes.length === size ? bytes : bytes.slice(0, size);
}
