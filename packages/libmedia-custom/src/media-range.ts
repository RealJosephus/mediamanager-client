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
  void response.body?.cancel().catch(() => undefined);
  throw new MediaHttpError(response.status);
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

export function rangeValidator(version?: MediaVersion) {
  return strongTag(version?.etag) ?? version?.modified;
}

export function singleMediaBody(headers: Headers) {
  return (headers.get('Content-Encoding') ?? 'identity').toLowerCase() === 'identity'
    && !/(?:^|,)\s*multipart\//iu.test(headers.get('Content-Type') ?? '');
}

const transformHeaders = ['X-Stream-Raw-Bytes', 'X-Stream-Retained-Bytes', 'X-Stream-Stripped-Tracks',
  'X-Stream-Keep-Tracks', 'X-Stream-Window-Range', 'X-Stream-Window-Layout',
  'X-Stream-Source-ETag', 'X-Stream-Source-Last-Modified'];

export function originalMediaBytes(headers: Headers) {
  return singleMediaBody(headers) && (headers.get('X-Stream-Stripped-Bytes') ?? '0') === '0'
    && !transformHeaders.some(name => headers.has(name));
}

export async function readMediaRange(response: Response, start: number, end: number, expected?: MediaVersion, received?: (bytes: number) => void) {
  checkMediaStatus(response);
  const range = parseContentRange(response.headers.get('Content-Range'));
  const etag = response.headers.get('ETag');
  const date = response.headers.get('Last-Modified');
  const modified = date && !strongTag(etag) && Number.isFinite(Date.parse(date)) && new Date(date).toUTCString() === date
    ? date : undefined;
  const length = response.headers.get('Content-Length');
  if (response.status !== 206 || !originalMediaBytes(response.headers)
    || !range || range.start !== start || range.end !== Math.min(end, range.size - 1)
    || (length !== null && (!/^\d+$/.test(length) || Number(length) !== range.end - range.start + 1))
    || (expected && (range.size !== expected.size || (expected.etag !== undefined && expected.etag !== etag)
      || (expected.modified !== undefined && expected.modified !== modified)))) {
    await response.body?.cancel();
    throw new Error('The media origin did not return the expected byte range');
  }
  const bytes = await boundedBody(response, range.end - range.start + 1, received);
  if (bytes.length !== range.end - range.start + 1) throw new Error('The media byte range was incomplete');
  return { ...range, etag, modified, bytes };
}

export async function boundedBody(response: Response, maxBytes: number, received?: (bytes: number) => void) {
  if (!response.body) throw new Error('The media response was empty');
  const reader = response.body.getReader(), parts: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const next = await reader.read();
      if (next.done) break;
      size += next.value.length;
      received?.(next.value.length);
      if (size > maxBytes) throw new Error('The media response exceeded its byte window');
      parts.push(next.value);
    }
  } finally { await reader.cancel().catch(() => undefined); reader.releaseLock(); }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const part of parts) { bytes.set(part, offset); offset += part.length; }
  return bytes;
}
