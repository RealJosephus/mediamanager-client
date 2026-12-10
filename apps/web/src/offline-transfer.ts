import type { SourceDownloadRequest } from '@mediamanager/plugin-sdk';

type OpenDownload = (request: SourceDownloadRequest) => Promise<Response>;
export interface ByteCheckpoint {
  bytes: number;
  total: number | null;
  validator: string | null;
}

function byteValidator(headers: Headers) {
  const tag = headers.get('ETag');
  if (tag !== null) return /^"[\x21\x23-\x7e\x80-\xff]*"$/.test(tag) ? tag : null;
  // An HTTP date can be used in If-Range only when it qualifies as a strong validator.
  const modified = headers.get('Last-Modified');
  const time = Date.parse(modified ?? '');
  const sent = Date.parse(headers.get('Date') ?? '');
  return Number.isFinite(time) && modified === new Date(time).toUTCString() && sent - time >= 60000 ? modified : null;
}

function byteLength(value: string | null) {
  if (value === null) return null;
  const size = Number(value);
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(size)) throw new Error('response');
  return size;
}

function matchesResume(response: Response, checkpoint: ByteCheckpoint) {
  const range = /^bytes (\d+)-(\d+)\/(\d+)$/i.exec(response.headers.get('Content-Range') ?? '');
  if (!range || byteValidator(response.headers) !== checkpoint.validator) return false;
  const [start, end, size] = range.slice(1).map(Number);
  return Number.isSafeInteger(size) && start === checkpoint.bytes && end !== undefined && end >= start
    && end + 1 === size && (checkpoint.total === null || size === checkpoint.total);
}

export async function openDownloadBody(open: OpenDownload, checkpoint: ByteCheckpoint, signal: AbortSignal) {
  const resume = checkpoint.bytes > 0 && checkpoint.validator ? { offset: checkpoint.bytes, validator: checkpoint.validator } : undefined;
  let response = await open({ resume, signal });
  try {
    // A changed file may return a full 200 directly, or invalidate the old range.
    // Never infer completion from a 416 or append an unverifiable 206.
    if (resume && (response.status === 416 || response.status === 412
      || (response.status === 206 && !matchesResume(response, checkpoint)))) {
      await response.body?.cancel();
      signal.throwIfAborted();
      response = await open({ signal });
      if (response.status === 206) throw new Error('response');
    }
    if (response.status === 401 || response.status === 403 || response.status === 400) throw new Error('forbidden');
    const append = response.status === 206 && !!resume;
    if (!append && response.status !== 200) throw new Error('request');
    const encoding = response.headers.get('Content-Encoding');
    const contentType = response.headers.get('Content-Type')?.split(';')[0]?.trim().toLowerCase() || 'application/octet-stream';
    if (!response.body || (encoding && encoding.toLowerCase() !== 'identity')
      || /^(text\/|application\/(?:[\w.+-]*\+)?(?:json|xml)$)/.test(contentType)
      || (!append && response.headers.has('Content-Range'))) throw new Error('response');
    const length = byteLength(response.headers.get('Content-Length'));
    const total = append ? byteLength(response.headers.get('Content-Range')!.split('/')[1]!) : length;
    if (total === 0 || (append && length !== null && checkpoint.bytes + length !== total)) throw new Error('response');
    return { body: response.body, append, total, validator: byteValidator(response.headers), contentType };
  } catch (error) {
    await response.body?.cancel().catch(() => undefined);
    throw error;
  }
}

/** Bound memory and apply disk backpressure even if a transport delivers a very large body chunk. */
export async function writeDownloadBody(body: ReadableStream<Uint8Array>, checkpoint: ByteCheckpoint,
  signal: AbortSignal, commit: (chunk: Uint8Array<ArrayBuffer>) => Promise<void>, chunkSize = 4 * 1024 * 1024) {
  const reader = body.getReader();
  const abort = () => { void reader.cancel().catch(() => undefined); };
  signal.addEventListener('abort', abort, { once: true });
  const buffer = new Uint8Array(chunkSize);
  let bytes = checkpoint.bytes, used = 0, first = true, lastCommit = performance.now();
  try {
    for (;;) {
      signal.throwIfAborted();
      const { done, value } = await reader.read();
      signal.throwIfAborted();
      if (done) break;
      bytes += value.byteLength;
      if (!Number.isSafeInteger(bytes) || (checkpoint.total !== null && bytes > checkpoint.total)) throw new Error('response');
      for (let offset = 0; offset < value.length;) {
        const take = Math.min(buffer.length - used, value.length - offset);
        buffer.set(value.subarray(offset, offset + take), used);
        used += take;
        offset += take;
        // Checkpoint the first network read promptly, then coalesce reads into larger OPFS files.
        if (first || used === buffer.length || (used >= 65536 && performance.now() - lastCommit >= 2000)) {
          await commit(buffer.subarray(0, used));
          first = false;
          lastCommit = performance.now();
          used = 0;
        }
      }
    }
    if (!bytes || (checkpoint.total !== null && bytes !== checkpoint.total)) throw new Error('response');
    if (used) await commit(buffer.subarray(0, used));
  } finally {
    signal.removeEventListener('abort', abort);
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}
