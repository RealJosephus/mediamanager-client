import { byteWindow, createMatroskaLoader } from './cluster-window.ts';
import { awaitMedia, type MediaHttpError, type RangeHeaders } from '@mediamanager/host-core/media-range';
import { directRanges, type DirectRangeFallback } from './direct-ranges.ts';
export type { DirectRangeFallback };

interface FetchInput {
  open(info: { url: string; httpOptions: RequestInit }, range?: { from: number; to: number }): Promise<number>;
  size(): Promise<bigint>;
  seek(position: bigint): Promise<number>;
  read(output: Uint8Array): Promise<number>;
  stop(): Promise<void>;
}
export type FetchInputConstructor = new (options: { preload?: number; disableSegment?: boolean; retryCount: number }) => FetchInput;

const segmentSize = 5 * 1024 * 1024;
const indexSize = 64 * 1024;

// Each demuxer has its own cursor, but opening the same MKV twice should
// only read its bytes once. Keep libmedia's size and seekability detection.
export async function openDirectMatroska(url: string, FetchInput: FetchInputConstructor, owner: AbortSignal,
  rangeFetch?: typeof fetch, fallback?: DirectRangeFallback, fields?: RangeHeaders) {
  owner.throwIfAborted();
  const lifetime = new AbortController();
  const signal = AbortSignal.any([owner, lifetime.signal]);
  const info = { url, httpOptions: { credentials: 'omit', referrerPolicy: 'no-referrer' } } as const;
  const first = new FetchInput({ preload: segmentSize, retryCount: 3 });
  const segments = new Set<ReturnType<typeof segment>>();
  const stop = (input: FetchInput) => { void input.stop().catch(() => {}); };
  const close = () => lifetime.abort();
  let opening = true;
  signal.addEventListener('abort', () => {
    if (opening) stop(first);
    for (const part of segments) part.close();
    segments.clear();
  }, { once: true });
  let size: number;
  const probe = new AbortController();
  const probing = AbortSignal.any([signal, probe.signal]);
  const timer = setTimeout(() => probe.abort(new DOMException('Matroska probe stalled', 'TimeoutError')), 15000);
  try {
    const result = await awaitMedia(first.open(info), probing, () => stop(first));
    probing.throwIfAborted();
    size = result < 0 ? 0 : Number(await awaitMedia(first.size(), probing));
    probing.throwIfAborted();
    if (!Number.isSafeInteger(size) || size <= 0 || await awaitMedia(first.seek(0n), probing) < 0) { close(); return; }
    probing.throwIfAborted();
  } catch (reason) { close(); throw reason; }
  finally { clearTimeout(timer); }

  // The generic demuxer input does not expose response headers. For indexed
  // previews, observe the same GETs that fill the shared playback windows.
  const tracked = rangeFetch && directRanges(url, size, rangeFetch, signal, fallback, fields);
  if (tracked) stop(first);
  function segment(start: number, input = tracked ? undefined : new FetchInput({ disableSegment: true, retryCount: 3 })) {
    const limit = Math.min(size, start + segmentSize);
    const body = tracked?.stream(start, limit - 1);
    const bytes = new Uint8Array(limit - start);
    const window = byteWindow(start, bytes);
    window.end = start;
    let pending: Promise<void> | undefined;
    let readers = 0;
    let closed = false;
    function close() {
      if (!closed) {
        body?.stop();
        if (input) stop(input);
      }
      closed = true;
    }
    async function advance() {
      if (window.end === start && input && input !== first && await input.open(info, { from: start, to: limit - 1 }) < 0)
        throw Error('Cannot open Matroska range');
      if (closed) throw Error('Matroska range closed');
      const offset = window.end - start;
      const count = await (body ?? input!).read(bytes.subarray(offset, offset + 64 * 1024));
      if (closed) throw Error('Matroska range closed');
      if (count <= 0 || count > limit - window.end) throw Error('Incomplete Matroska range');
      window.end += count;
      if (window.end === limit) close();
    }
    return {
      close,
      start,
      get end() { return window.end; },
      bytes,
      get pending() { return pending; },
      contains(position: number) {
        // A far forward seek must not download the unused part of a segment.
        return start <= position && position < limit && position - window.end <= 256 * 1024;
      },
      async read(position: number, cursor: AbortSignal) {
        cursor.throwIfAborted();
        if (position < window.end) return window;
        readers++;
        const release = () => {
          if (--readers === 0 && pending) {
            segments.delete(this);
            close();
          }
        };
        cursor.addEventListener('abort', release, { once: true });
        try {
          while (position >= window.end) {
            cursor.throwIfAborted();
            pending ??= advance().catch(error => {
              // Never continue a failed or cancelled input at an assumed offset.
              segments.delete(this);
              close();
              throw error;
            }).finally(() => { pending = undefined; });
            await pending;
          }
          return window;
        } finally {
          cursor.removeEventListener('abort', release);
          if (!cursor.aborted) release();
        }
      },
    };
  }
  segments.add(segment(0, tracked ? undefined : first));
  opening = false;

  async function readWindow(position: number, cursor: AbortSignal) {
    for (;;) {
      cursor.throwIfAborted();
      const current = [...segments];
      let part = current.find(range => range.contains(position));
      if (part) segments.delete(part);
      else {
        if (segments.size === 3) {
          const idle = current.find(range => !range.pending);
          if (!idle) {
            await Promise.race(current.map(range => range.pending)).catch(() => {});
            continue;
          }
          idle.close();
          segments.delete(idle);
        }
        // Tags and Cues often sit a few KiB apart at EOF. Keep the head stream
        // alive while reading them so the return to the first Cluster is free.
        const start = position >= size - indexSize ? Math.max(0, size - indexSize) : position;
        part = segment(start);
      }
      segments.add(part);
      return part.read(position, cursor);
    }
  }
  // Capture only the contiguous prefix already read by the movie. A partial
  // Cluster may contain the entire keyframe. Never advance an input, expose
  // unwritten bytes, or evict a decoder window on behalf of the timeline.
  function bufferedRange(start: number, end: number) {
    if (signal.aborted || !Number.isSafeInteger(start) || !Number.isSafeInteger(end) ||
      start < 0 || end < start || end >= size || end - start >= 512 * 1024) return;
    let position = start;
    let result: Uint8Array<ArrayBuffer> | undefined;
    while (position <= end) {
      let next: ReturnType<typeof segment> | undefined;
      for (const part of segments) {
        if (part.start <= position && part.end > position && (!next || part.end > next.end)) next = part;
      }
      if (!next) break;
      const limit = Math.min(end + 1, next.end);
      result ??= new Uint8Array(end - start + 1);
      result.set(next.bytes.subarray(position - next.start, limit - next.start), position - start);
      position = limit;
    }
    return result?.subarray(0, position - start);
  }
  // Copy only initialized data before yielding. A decoder can retire or
  // extend its window while the separate font request is in flight.
  async function readAttachmentRange(start: number, end: number, cursor: AbortSignal) {
    signal.throwIfAborted();
    cursor.throwIfAborted();
    if (!tracked || !Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 ||
      end < start || end >= size || end - start >= 8 * 1024 * 1024) throw Error('Invalid attachment range');
    const parts = [...segments].filter(part => part.start <= end && part.end > start && part.end > part.start)
      .sort((a, b) => a.start - b.start);
    if (!parts.length) return tracked.attachmentRange(start, end, cursor);
    const bytes = new Uint8Array(end - start + 1);
    const gaps: [number, number][] = [];
    let position = start;
    for (const part of parts) {
      const offset = Math.max(position, part.start), limit = Math.min(end + 1, part.end);
      if (limit <= offset) continue;
      if (position < offset) gaps.push([position, offset - 1]);
      bytes.set(part.bytes.subarray(offset - part.start, limit - part.start), offset - start);
      position = limit;
    }
    if (position <= end) gaps.push([position, end]);
    for (const [first, last] of gaps) {
      const part = await tracked.attachmentRange(first, last, cursor);
      signal.throwIfAborted();
      cursor.throwIfAborted();
      bytes.set(part, first - start);
    }
    return bytes;
  }
  return { createLoader: (Base: new () => object, failed?: (error: MediaHttpError) => void) =>
    createMatroskaLoader(Base, size, signal, readWindow, failed),
    bufferedRange, previewRange: tracked?.previewRange, readAttachmentRange: tracked ? readAttachmentRange : undefined, close };
}
