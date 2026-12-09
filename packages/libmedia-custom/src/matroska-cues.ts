interface Bounds { start: number; end: number }
interface EbmlElement extends Bounds { id: number; offset: number; size: number; complete: boolean }

const EBML_HEADER_ID = 0x1a45dfa3;
const SEGMENT_ID = 0x18538067;
const SEEK_HEAD_ID = 0x114d9b74;
const SEEK_ID = 0x4dbb;
const SEEK_TARGET_ID = 0x53ab;
const SEEK_POSITION_ID = 0x53ac;
const INFO_ID = 0x1549a966;
const TIMESTAMP_SCALE_ID = 0x2ad7b1;
const TRACKS_ID = 0x1654ae6b;
const TRACK_ENTRY_ID = 0xae;
const TRACK_NUMBER_ID = 0xd7;
const TRACK_TYPE_ID = 0x83;
export const CLUSTER_ID = 0x1f43b675;
const CUES_ID = 0x1c53bb6b;
const CUE_POINT_ID = 0xbb;
const CUE_TIME_ID = 0xb3;
const CUE_TRACK_POSITIONS_ID = 0xb7;
const CUE_TRACK_ID = 0xf7;
const CUE_CLUSTER_POSITION_ID = 0xf1;
const CUE_RELATIVE_POSITION_ID = 0xf0;

function* ebmlElements(data: Uint8Array, bounds: Bounds = { start: 0, end: data.length }): Generator<EbmlElement> {
  let at = bounds.start;
  function readVint(isId: boolean) {
    if (at >= bounds.end || !data[at]) return;
    let mask = 128, width = 1;
    while (!(data[at]! & mask)) { mask >>= 1; width++; }
    if (width > (isId ? 4 : 8) || at + width > bounds.end) return;
    let value = isId ? data[at++]! : data[at++]! & (mask - 1);
    let unknown = !isId && value === mask - 1;
    for (let i = 1; i < width; i++) {
      const byte = data[at++]!;
      value = value * 256 + byte;
      unknown &&= byte === 255;
    }
    return unknown ? Infinity : Number.isSafeInteger(value) ? value : undefined;
  }
  while (at < bounds.end) {
    const offset = at, id = readVint(true), size = readVint(false);
    if (id === undefined || size === undefined) return;
    yield { id, offset, start: at, end: Math.min(bounds.end, at + size), size, complete: size <= bounds.end - at };
    if (!Number.isFinite(size)) return;
    at += size;
  }
}

function readUint(data: Uint8Array, element: EbmlElement): number | undefined {
  if (!element.complete || element.size > 8) return;
  let value = 0;
  for (let i = element.start; i < element.end; i++) value = value * 256 + data[i]!;
  return Number.isSafeInteger(value) ? value : undefined;
}

export interface MatroskaHeaderIndex {
  segmentDataOffset: number;
  timestampScaleNs: number;
  cuesOffset?: number;
  cuesInline?: Uint8Array;
  tracks?: readonly { number: number; type: number }[];
  firstCluster?: number;
}

export function matroskaElementHeader(bytes: Uint8Array) {
  const element = ebmlElements(bytes).next().value;
  if (!element) return;
  return { id: element.id, headerLength: element.start, payloadLength: element.size };
}

/**
 * Inspect the initial Matroska/WebM header bytes to locate Segment data origin,
 * TimestampScale, and the Cues element offset (via SeekHead or inline Cues).
 */
export function parseMatroskaHeaderIndex(header: Uint8Array): MatroskaHeaderIndex | undefined {
  let sawEbml = false;
  for (const root of ebmlElements(header)) {
    if (root.id === EBML_HEADER_ID) { sawEbml = true; continue; }
    if (root.id !== SEGMENT_ID || !sawEbml) continue;
    let timestampScaleNs = 1_000_000;
    let cuesOffset: number | undefined;
    let cuesInline: Uint8Array | undefined;
    let firstCluster: number | undefined;
    let tracks: { number: number; type: number }[] | undefined;
    for (const child of ebmlElements(header, root)) {
      if (child.id === INFO_ID && child.complete) {
        for (const field of ebmlElements(header, child)) {
          if (field.id === TIMESTAMP_SCALE_ID) {
            const parsed = readUint(header, field);
            if (parsed && parsed > 0) timestampScaleNs = parsed;
          }
        }
      } else if (child.id === SEEK_HEAD_ID && child.complete && cuesOffset === undefined) {
        for (const seek of ebmlElements(header, child)) {
          if (seek.id !== SEEK_ID || !seek.complete) continue;
          let targetId: number | undefined, pos: number | undefined;
          for (const field of ebmlElements(header, seek)) {
            if (field.id === SEEK_TARGET_ID) targetId = readUint(header, field);
            if (field.id === SEEK_POSITION_ID) pos = readUint(header, field);
          }
          if (targetId === CUES_ID && pos !== undefined) {
            cuesOffset = root.start + pos;
          }
        }
      } else if (child.id === CUES_ID) {
        cuesOffset = child.offset;
        if (child.complete) cuesInline = header.subarray(child.start, child.end);
      } else if (child.id === TRACKS_ID && child.complete) {
        tracks = [];
        for (const entry of ebmlElements(header, child)) {
          if (entry.id !== TRACK_ENTRY_ID || !entry.complete) continue;
          let number: number | undefined, type: number | undefined;
          for (const field of ebmlElements(header, entry)) {
            if (field.id === TRACK_NUMBER_ID) number = readUint(header, field);
            if (field.id === TRACK_TYPE_ID) type = readUint(header, field);
          }
          if (number && type) tracks.push({ number, type });
        }
      } else if (child.id === CLUSTER_ID && firstCluster === undefined) {
        firstCluster = child.offset;
      }
    }
    return { segmentDataOffset: root.start, timestampScaleNs, cuesOffset, cuesInline,
      ...(tracks?.length ? { tracks } : {}), ...(firstCluster === undefined ? {} : { firstCluster }) };
  }
}

export interface MatroskaCueEntry {
  timeSeconds: number;
  trackNumber: number;
  clusterOffset: number;
  relativePosition?: number;
}

/**
 * Parse a Matroska Cues payload (either the full Cues element including its EBML header
 * or the raw inner CuePoint bytes) into sorted keyframe byte offsets.
 */
export function parseMatroskaCues(
  bytes: Uint8Array,
  segmentDataOffset: number,
  timestampScaleNs = 1_000_000,
): MatroskaCueEntry[] {
  let bounds: Bounds = { start: 0, end: bytes.length };
  const first = ebmlElements(bytes).next().value;
  if (first && first.id === CUES_ID) {
    if (!first.complete) return [];
    bounds = { start: first.start, end: first.end };
  }
  const entries: MatroskaCueEntry[] = [];
  for (const point of ebmlElements(bytes, bounds)) {
    if (point.id !== CUE_POINT_ID || !point.complete) continue;
    let cueTime: number | undefined;
    const positions: { trackNumber: number; clusterOffset: number; relativePosition?: number }[] = [];
    for (const field of ebmlElements(bytes, point)) {
      if (field.id === CUE_TIME_ID) cueTime = readUint(bytes, field);
      else if (field.id === CUE_TRACK_POSITIONS_ID && field.complete) {
        let trackNumber: number | undefined;
        let clusterPos: number | undefined;
        let relativePosition: number | undefined;
        for (const posField of ebmlElements(bytes, field)) {
          if (posField.id === CUE_TRACK_ID) trackNumber = readUint(bytes, posField);
          else if (posField.id === CUE_CLUSTER_POSITION_ID) clusterPos = readUint(bytes, posField);
          else if (posField.id === CUE_RELATIVE_POSITION_ID) relativePosition = readUint(bytes, posField);
        }
        if (trackNumber !== undefined && clusterPos !== undefined) {
          positions.push({ trackNumber, clusterOffset: segmentDataOffset + clusterPos, relativePosition });
        }
      }
    }
    if (cueTime === undefined) continue;
    const timeSeconds = (cueTime * timestampScaleNs) / 1e9;
    for (const pos of positions) {
      entries.push({ timeSeconds, ...pos });
    }
  }
  return entries.sort((a, b) => a.timeSeconds - b.timeSeconds || a.clusterOffset - b.clusterOffset);
}

export interface CueByteRange {
  timeSeconds: number;
  start: number;
  end: number;
}

/**
 * Resolve a bounded 256-512 KiB HTTP byte range for the nearest keyframe at or before targetSeconds.
 */
export function lookupCueByteRange(
  cues: readonly MatroskaCueEntry[],
  targetSeconds: number,
  fileSize: number,
  options: { preferredTrack?: number; minWindowBytes?: number; maxWindowBytes?: number } = {},
): CueByteRange | undefined {
  if (!cues.length || !Number.isFinite(targetSeconds) || targetSeconds < 0 || fileSize <= 0) return;
  const filtered = options.preferredTrack !== undefined
    ? cues.filter(c => c.trackNumber === options.preferredTrack)
    : cues;
  const list = filtered.length ? filtered : cues;
  let low = 0, high = list.length - 1, best = 0;
  while (low <= high) {
    const mid = (low + high) >> 1;
    if (list[mid]!.timeSeconds <= targetSeconds) { best = mid; low = mid + 1; }
    else high = mid - 1;
  }
  const cue = list[best]!;
  if (cue.clusterOffset >= fileSize) return;
  const minWindow = options.minWindowBytes ?? 256 * 1024;
  const maxWindow = options.maxWindowBytes ?? 512 * 1024;
  const nextOffset = list[best + 1]?.clusterOffset;
  const span = nextOffset && nextOffset > cue.clusterOffset
    ? Math.min(maxWindow, Math.max(minWindow, nextOffset - cue.clusterOffset))
    : minWindow;
  const end = Math.min(fileSize - 1, cue.clusterOffset + span - 1);
  return { timeSeconds: cue.timeSeconds, start: cue.clusterOffset, end };
}

export interface CuesThumbnailSchedulerOptions<TFrame> {
  cues: readonly MatroskaCueEntry[];
  fileSize: number;
  preferredTrack?: number;
  debounceMs?: number;
  maxLatencyMs?: number;
  maxCacheEntries?: number;
  isBuffered?: (seconds: number) => boolean;
  fetchRange: (range: CueByteRange, signal: AbortSignal) => Promise<{ status: number; frame: TFrame | null }>;
  onFrame: (timeSeconds: number, frame: TFrame) => void;
  now?: () => number;
  schedule?: (fn: () => void, ms: number) => unknown;
  cancelSchedule?: (handle: unknown) => void;
}

/**
 * Tier-2 opportunistic thumbnail scheduler over Matroska Cues:
 * - Zero extra requests for already-buffered or cached positions.
 * - Debounces pointer hovers (>= 220 ms) before issuing a single bounded micro-Range request.
 * - Single concurrency: hovering to a new position aborts any in-flight request immediately.
 * - Silent circuit breaker when latency exceeds 800 ms, server rate-limits (429/503), or Cues are missing.
 */
export function createCuesThumbnailScheduler<TFrame>(options: CuesThumbnailSchedulerOptions<TFrame>) {
  const debounceMs = options.debounceMs ?? 220;
  const maxLatencyMs = options.maxLatencyMs ?? 800;
  const maxCache = options.maxCacheEntries ?? 64;
  const now = options.now ?? (() => performance.now());
  const schedule = options.schedule ?? ((fn: () => void, ms: number) => setTimeout(fn, ms));
  const cancelSchedule = options.cancelSchedule ?? ((handle: unknown) => clearTimeout(handle as ReturnType<typeof setTimeout>));
  const cache = new Map<number, TFrame>();
  let timer: unknown;
  let active: AbortController | undefined;
  let tripped = options.cues.length === 0;
  let closed = false;
  let requestCount = 0;

  function cancelPending() {
    if (timer !== undefined) { cancelSchedule(timer); timer = undefined; }
    if (active) { active.abort(); active = undefined; }
  }

  function hover(targetSeconds: number): TFrame | undefined {
    cancelPending();
    if (closed || tripped) return;
    const range = lookupCueByteRange(options.cues, targetSeconds, options.fileSize, {
      preferredTrack: options.preferredTrack,
    });
    if (!range) return;
    const cached = cache.get(range.start);
    if (cached !== undefined) {
      cache.delete(range.start);
      cache.set(range.start, cached);
      return cached;
    }
    if (options.isBuffered?.(targetSeconds)) return;

    timer = schedule(() => {
      timer = undefined;
      if (closed || tripped) return;
      const controller = active = new AbortController();
      const started = now();
      requestCount++;
      void options.fetchRange(range, controller.signal).then(result => {
        if (controller.signal.aborted || closed) return;
        const elapsed = now() - started;
        if (result.status === 429 || result.status === 503 || elapsed > maxLatencyMs) {
          tripped = true;
          return;
        }
        if (result.status >= 200 && result.status < 300 && result.frame !== null) {
          if (cache.size >= maxCache) {
            const oldest = cache.keys().next();
            if (!oldest.done) cache.delete(oldest.value);
          }
          cache.set(range.start, result.frame);
          options.onFrame(range.timeSeconds, result.frame);
        }
      }).catch(() => {
        if (!controller.signal.aborted && !closed) tripped = true;
      }).finally(() => {
        if (active === controller) active = undefined;
      });
    }, debounceMs);
    return undefined;
  }

  return {
    hover,
    cancel: cancelPending,
    isCircuitBroken: () => tripped,
    getRequestCount: () => requestCount,
    close() {
      closed = true;
      cancelPending();
      cache.clear();
    },
  };
}
