import { awaitMedia, discardMedia, originalMediaBytes } from './media-range.ts';
import type { SourceDownloadRequest } from '@mediamanager/plugin-sdk';

type OpenDownload = (request: SourceDownloadRequest) => Promise<Response>;
export interface ByteCheckpoint {
  bytes: number;
  total: number | null;
  validator: string | null;
  /** Retain the origin modification time even when If-Range uses a strong tag. */
  modified?: string | null;
}

function byteValidator(headers: Headers) {
  const tag = headers.get('ETag');
  if (tag !== null) return /^"[\x21\x23-\x7e\x80-\xff]*"$/.test(tag) ? tag : null;
  // An HTTP date can be used in If-Range only when it qualifies as a strong validator.
  const modified = headers.get('Last-Modified');
  const time = Date.parse(modified ?? '');
  const date = headers.get('Date');
  const sent = Date.parse(date ?? '');
  return Number.isFinite(time) && modified === new Date(time).toUTCString()
    && sent - time >= 60000 && date === new Date(sent).toUTCString() ? modified : null;
}

function byteLength(value: string | null) {
  if (value === null) return null;
  const size = Number(value);
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(size)) throw new Error('response');
  return size;
}

interface DownloadBody {
  body: ReadableStream<Uint8Array>;
  append: boolean;
  total: number | null;
  validator: string | null;
  modified: string | null;
  contentType: string;
  /** Exclusive end of just this HTTP response, in original file coordinates. */
  end: number | null;
  next?: () => Promise<DownloadBody>;
}

function resumeRange(response: Response, checkpoint: ByteCheckpoint) {
  const range = /^bytes (\d+)-(\d+)\/(\d+)$/i.exec(response.headers.get('Content-Range') ?? '');
  if (!range || !checkpoint.validator || byteValidator(response.headers) !== checkpoint.validator ||
      checkpoint.modified != null && response.headers.get('Last-Modified') !== checkpoint.modified) return;
  const start = Number(range[1]), last = Number(range[2]), total = Number(range[3]);
  const length = byteLength(response.headers.get('Content-Length'));
  if (!Number.isSafeInteger(total) || !Number.isSafeInteger(last) || !Number.isSafeInteger(start)
    || start !== checkpoint.bytes || last < start || last >= total || (checkpoint.total !== null && total !== checkpoint.total)
    || (length !== null && length !== last - start + 1)) return;
  return { end: last + 1, total, validator: checkpoint.validator };
}

export async function openDownloadBody(open: OpenDownload, checkpoint: ByteCheckpoint, signal: AbortSignal): Promise<DownloadBody> {
  signal.throwIfAborted();
  const resume = checkpoint.bytes > 0 && checkpoint.validator ? { offset: checkpoint.bytes, validator: checkpoint.validator } : undefined;
  let response = await awaitMedia(open({ resume, signal }), signal, discardMedia);
  try {
    signal.throwIfAborted();
    const range = resume && response.status === 206 ? resumeRange(response, checkpoint) : undefined;
    // A changed file may return a full 200 directly, or invalidate the old range.
    // Never infer completion from a 416 or append an unverifiable 206.
    if (resume && (response.status === 416 || response.status === 412
      || (response.status === 206 && !range))) {
      discardMedia(response);
      signal.throwIfAborted();
      response = await awaitMedia(open({ signal }), signal, discardMedia);
      signal.throwIfAborted();
      if (response.status === 206) throw new Error('response');
    }
    if (response.status === 401 || response.status === 403 || response.status === 400) throw new Error('forbidden');
    if (!range && response.status !== 200) throw new Error('request');
    const mime = response.headers.get('Content-Type') ?? 'application/octet-stream';
    const contentType = mime.split(';')[0]!.trim().toLowerCase();
    if (!response.body || !originalMediaBytes(response.headers) || /,\s*[^,;\s/]+\//u.test(mime)
      || !/^[^\s,;/]+\/[^\s,;/]+$/u.test(contentType) || /^(?:text\/|audio\/x-scpls$)|(?:json|xml)$|mpegurl/u.test(contentType)
      || (!range && response.headers.has('Content-Range'))) throw new Error('response');
    const total = range?.total ?? byteLength(response.headers.get('Content-Length'));
    if (total === 0) throw new Error('response');
    const modified = response.headers.get('Last-Modified');
    const next = range && range.end < range.total
      ? () => openDownloadBody(open, { bytes: range.end, total: range.total, validator: range.validator, modified }, signal)
      : undefined;
    return { body: response.body, append: !!range, total, end: range?.end ?? total,
      validator: byteValidator(response.headers), modified, contentType, next };
  } catch (error) {
    discardMedia(response);
    throw error;
  }
}

/** Coalesce capped ranges into the same bounded disk chunks. A full replacement
 * is handed back untouched so the caller can reset the manifest and files. */
export async function writeDownloadBody(response: DownloadBody, checkpoint: ByteCheckpoint,
  signal: AbortSignal, commit: (chunk: Uint8Array<ArrayBuffer>, modified: string | null) => Promise<void>, chunkSize = 4 * 1024 * 1024): Promise<DownloadBody | undefined> {
  if (!Number.isSafeInteger(chunkSize) || chunkSize <= 0) throw new RangeError('chunkSize');
  const buffer = new Uint8Array(chunkSize);
  let bytes = checkpoint.bytes, used = 0, first = true, lastCommit = performance.now();
  async function flush() {
    signal.throwIfAborted();
    await commit(buffer.subarray(0, used), response.modified);
    signal.throwIfAborted();
    first = false;
    lastCommit = performance.now();
    used = 0;
  }
  for (;;) {
    const reader = response.body.getReader();
    const abort = () => { void reader.cancel().catch(() => undefined); };
    signal.addEventListener('abort', abort, { once: true });
    try {
      for (;;) {
        signal.throwIfAborted();
        const { done, value } = await reader.read();
        signal.throwIfAborted();
        if (done) break;
        if (!value.byteLength) continue;
        bytes += value.byteLength;
        if (!Number.isSafeInteger(bytes) || (response.end !== null && bytes > response.end)) throw new Error('response');
        // A capped response can still fail after its declared interval. Do
        // not let a retry skip past the interval until EOF has been verified.
        const final = bytes === response.end;
        if (final) {
          for (;;) {
            const tail = await reader.read();
            signal.throwIfAborted();
            if (tail.done) break;
            if (tail.value.byteLength) throw new Error('response');
          }
        }
        for (let offset = 0; offset < value.length;) {
          const take = Math.min(buffer.length - used, value.length - offset);
          buffer.set(value.subarray(offset, offset + take), used);
          used += take;
          offset += take;
          if (first || used === buffer.length || (used >= 65536 && performance.now() - lastCommit >= 2000)) await flush();
        }
        if (final) break;
      }
      if (response.end !== null && bytes !== response.end) throw new Error('response');
    } finally {
      signal.removeEventListener('abort', abort);
      void reader.cancel().catch(() => undefined);
      reader.releaseLock();
    }
    signal.throwIfAborted();
    if (!response.next) break;
    response = await response.next();
    if (!response.append) return response;
  }
  if (!bytes || (checkpoint.total !== null && bytes !== checkpoint.total)) throw new Error('response');
  if (used) await flush();
  return undefined;
}
