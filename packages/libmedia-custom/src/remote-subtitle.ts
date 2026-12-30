import { checkMediaStatus, discardMedia, fetchMediaResponse, mediaVersion, parseContentRange, rangeValidator,
  readMediaRange, unfilteredMedia, type RangeHeaders } from '@mediamanager/host-core/media-range';
import { maxVobSubBytes } from './vobsub-index.ts';
import { singleMediaContentType } from '@mediamanager/plugin-sdk';

export type RemoteSubtitleFormat = 'vtt' | 'srt' | 'ass' | 'ssa' | 'sup' | 'mks' | 'idx' | 'ttml' | 'sami';
const textLimit = 16 * 1024 * 1024;
const step = 1024 * 1024;

/** Some servers return a complete file even on the first byte request. Bound
 * the decoded body as it arrives, including chunked and compressed responses. */
async function whole(response: Response, limit: number, signal: AbortSignal, append: (block: Uint8Array<ArrayBuffer>) => void,
  progress: () => void) {
  const header = response.headers.get('Content-Length');
  // Content-Length is CORS-safelisted, Content-Encoding is not. A compressed
  // response can therefore have a visible wire length but no visible coding.
  const coding = response.headers.get('Content-Encoding');
  const encoded = coding === null ? response.type === 'cors' : coding.toLowerCase() !== 'identity';
  if (response.status !== 200 || !response.body || response.headers.has('Content-Range')
    || header !== null && (!/^\d+$/u.test(header) || Number(header) > limit)) {
    discardMedia(response);
    throw Error('Invalid subtitle response');
  }
  const reader = response.body.getReader();
  let length = 0, used = 0, cancelled = false;
  const cancel = () => {
    if (cancelled) return;
    cancelled = true;
    void reader.cancel(signal.reason).catch(() => undefined);
  };
  signal.addEventListener('abort', cancel, { once: true });
  try {
    signal.throwIfAborted();
    const block = new Uint8Array(64 * 1024);
    for (;;) {
      const { done, value } = await reader.read();
      signal.throwIfAborted();
      if (done) break;
      if (!value.byteLength) continue;
      progress();
      if (value.byteLength > limit - length) throw Error('Subtitle exceeds maximum allowed size');
      length += value.byteLength;
      for (let offset = 0; offset < value.length;) {
        const n = Math.min(value.length - offset, block.length - used);
        block.set(value.subarray(offset, offset + n), used);
        offset += n;
        used += n;
        if (used === block.length) {
          append(block.slice());
          used = 0;
        }
      }
    }
    if (!length || !encoded && header !== null && length !== Number(header)) throw Error('Incomplete subtitle');
    if (used) append(block.slice(0, used));
  } catch (error) {
    cancel();
    signal.throwIfAborted();
    throw error;
  } finally {
    signal.removeEventListener('abort', cancel);
    reader.releaseLock();
  }
}

/** Fetch only a selected track. A separate range probe would waste both an
 * extraction and a round trip, so the first response is also window zero. */
export async function readRemoteSubtitle(url: string, format: RemoteSubtitleFormat | 'sub', owner: AbortSignal, fields?: RangeHeaders,
  onChunk?: (block: Uint8Array) => void, fetcher: typeof fetch = fetch, budget = maxVobSubBytes) {
  const bitmap = format === 'sup' || format === 'mks' || format === 'sub';
  const limit = Math.min(budget, bitmap ? maxVobSubBytes : textLimit);
  if (!Number.isSafeInteger(limit) || limit <= 0) throw Error('Invalid subtitle size limit');
  const timeout = new AbortController();
  const signal = AbortSignal.any([owner, timeout.signal]);
  let timer: ReturnType<typeof setTimeout> | undefined, due = 0;
  function checkIdle() {
    const remaining = due - performance.now();
    if (remaining > 0) timer = setTimeout(checkIdle, remaining);
    else timeout.abort(new DOMException('Subtitle read stalled', 'TimeoutError'));
  }
  function progress(ms = 30000) {
    const next = performance.now() + ms;
    if (timer === undefined || next < due) {
      clearTimeout(timer);
      timer = setTimeout(checkIdle, ms);
    }
    due = next;
  }
  const parts: Blob[] = [];
  function append(block: Uint8Array<ArrayBuffer>) {
    signal.throwIfAborted();
    parts.push(new Blob([block]));
    onChunk?.(block);
    signal.throwIfAborted();
  }
  async function get(start?: number, end?: number) {
    // The first request may have to start a server-side extraction.
    progress(!start ? 300000 : 30000);
    const response = await fetchMediaResponse(fetcher, url, { credentials: 'omit', referrerPolicy: 'no-referrer', signal,
      headers: start !== undefined ? { Range: 'bytes=' + start + '-' + end } : undefined });
    progress();
    checkMediaStatus(response);
    if (!singleMediaContentType(response.headers.get('Content-Type'), { allowXml: format === 'ttml' })) {
      discardMedia(response);
      throw Error('Invalid subtitle response');
    }
    if (!unfilteredMedia(response.headers, fields)) {
      discardMedia(response);
      throw Error('Unexpected filtered subtitle byte range');
    }
    return response;
  }
  try {
    let response = bitmap ? await get(0, step - 1) : await get();
    if (bitmap && response.status === 206) {
      const range = parseContentRange(response.headers.get('Content-Range'));
      if (response.headers.has('Content-Range') && (!range || range.size > limit || range.start !== 0)) {
        discardMedia(response);
        throw Error('Invalid subtitle window');
      }
      const version = range && mediaVersion(range.size, response.headers);
      if (version && (version.size <= step || rangeValidator(version))) {
        for (let start = 0; start < version.size; start += step) {
          const end = Math.min(start + step, version.size) - 1;
          if (start) response = await get(start, end);
          const part = await readMediaRange(response, start, end, version, () => progress(), signal, fields);
          append(part.bytes);
        }
        return new File(parts, 'subtitle.' + format);
      }
      // Older origins can hide Content-Range from browser JavaScript or
      // omit validators. Never concatenate unversioned partial responses.
      discardMedia(response);
      response = await get();
    }
    await whole(response, limit, signal, append, () => progress());
    signal.throwIfAborted();
    return new File(parts, 'subtitle.' + format);
  } finally { clearTimeout(timer); }
}
