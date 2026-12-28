interface Bounds { start: number; end: number }
export interface EbmlElement extends Bounds { id: number; offset: number; size: number; complete: boolean }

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
const FLAG_LACING_ID = 0x9c;
const TRACK_TIMESTAMP_SCALE_ID = 0x23314f;
const CODEC_DELAY_ID = 0x56aa;
export const CLUSTER_ID = 0x1f43b675;
const clusterChildren = new Set([0xe7, 0x5854, 0xa7, 0xab, 0xa3, 0xa0]);
const CUES_ID = 0x1c53bb6b;
const segmentElements = new Set([EBML_HEADER_ID, SEGMENT_ID, SEEK_HEAD_ID, INFO_ID, TRACKS_ID, CLUSTER_ID, CUES_ID,
  0x1941a469, 0x1043a770, 0x1254c367]);
const CUE_POINT_ID = 0xbb;
const CUE_TIME_ID = 0xb3;
const CUE_TRACK_POSITIONS_ID = 0xb7;
const CUE_TRACK_ID = 0xf7;
const CUE_CLUSTER_POSITION_ID = 0xf1;
const CUE_RELATIVE_POSITION_ID = 0xf0;

export function readVint(bytes: Uint8Array, at: number, end: number, kind: 'id' | 'size' | 'number' | 'delta') {
  const first = bytes[at];
  if (!first) return;
  const width = 1 + Math.clz32(first << 24);
  if (at + width > end || (kind === 'id' && width > 4)) return;
  const mask = 255 >> width;
  let value = kind === 'id' ? first : first & mask;
  // Subtract the high bit before accumulating the remaining octets. Even
  // an eight-byte biased VINT can represent a one-byte difference exactly.
  if (kind === 'delta') value -= (mask + 1) / 2;
  let unknown = kind === 'size' && value === mask;
  for (let i = 1; i < width; i++) {
    const byte = bytes[at + i]!;
    value = value * 256 + byte;
    unknown &&= byte === 255;
  }
  if (kind === 'delta') value++;
  if (unknown || Number.isSafeInteger(value)) return { value: unknown ? Infinity : value, next: at + width };
}

export function* ebmlElements(data: Uint8Array, bounds: Bounds = { start: 0, end: data.length }): Generator<EbmlElement> {
  let offset = bounds.start;
  while (offset < bounds.end) {
    const id = readVint(data, offset, bounds.end, 'id');
    if (!id) return;
    const length = readVint(data, id.next, bounds.end, 'size');
    if (!length) return;
    const { value: size, next: start } = length;
    yield { id: id.value, offset, start, end: Math.min(bounds.end, start + size), size, complete: size <= bounds.end - start };
    offset = start + size;
  }
}

export function readUint(data: Uint8Array, element: EbmlElement): number | undefined {
  if (!element.complete || element.size > 8) return;
  let value = 0;
  for (let i = element.start; i < element.end; i++) value = value * 256 + data[i]!;
  return Number.isSafeInteger(value) ? value : undefined;
}

interface MatroskaTrack {
  number: number;
  type: number;
  lacing?: boolean;
  timestampScale?: number;
  codecDelayNs?: number;
}

export interface MatroskaHeaderIndex {
  segmentDataOffset: number;
  segmentEnd?: number;
  timestampScaleNs: number;
  cuesOffset?: number;
  cuesInline?: Uint8Array;
  tracks?: readonly MatroskaTrack[];
  firstCluster?: number;
  clusterOffsets: readonly number[];
  boundaries: readonly number[];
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
export function parseMatroskaHeaderIndex(header: Uint8Array, fileSize?: number): MatroskaHeaderIndex | undefined {
  const parsed = inspectHeader(header, fileSize, false).next();
  return parsed.done ? parsed.value : undefined;
}

interface HeaderRead { start: number; end: number }

/** Continue at declared Segment child boundaries when a large attachment or
 * padding separates the track table, time base and index. No payload search. */
export async function readMatroskaHeaderIndex(prefix: Uint8Array, fileSize: number,
  read: (start: number, end: number) => Promise<Uint8Array>) {
  const plan = inspectHeader(prefix, fileSize, true);
  let step = plan.next();
  let bytesLeft = 1024 * 1024, readsLeft = 16;
  while (!step.done) {
    const { start, end } = step.value;
    const length = end - start + 1;
    if (--readsLeft < 0 || length <= 0 || length > bytesLeft) return;
    bytesLeft -= length;
    const bytes = await read(start, end);
    if (bytes.length !== length) return;
    step = plan.next(bytes);
  }
  return step.value;
}

function* inspectHeader(prefix: Uint8Array, fileSize: number | undefined, extend: boolean):
  Generator<HeaderRead, MatroskaHeaderIndex | undefined, Uint8Array> {
  if (fileSize !== undefined && (!Number.isSafeInteger(fileSize) || fileSize < prefix.length)) return;
  let sawEbml = false;
  for (const root of ebmlElements(prefix)) {
    if (root.id === EBML_HEADER_ID) { sawEbml = true; continue; }
    if (root.id !== SEGMENT_ID || !sawEbml) continue;
    let timestampScaleNs = 1_000_000;
    let cuesOffset: number | undefined;
    let cuesInline: Uint8Array | undefined;
    const clusterOffsets: number[] = [];
    let tracks: MatroskaTrack[] | undefined;
    const boundaries = new Set<number>();
    const segmentEnd = root.size === Infinity ? fileSize : root.start + root.size;
    if (segmentEnd !== undefined) {
      if (!Number.isSafeInteger(segmentEnd) || fileSize !== undefined && segmentEnd > fileSize) return;
      boundaries.add(segmentEnd);
    }
    let scanned = root.start, base = 0, header = prefix;
    let scaleSeen = false;
    while (scanned < (segmentEnd ?? root.end)) {
      const canRead = extend && segmentEnd !== undefined && !clusterOffsets.length;
      const local = scanned - base;
      const available = Math.min(header.length, (segmentEnd ?? root.end) - base);
      let child = ebmlElements(header, { start: local, end: available }).next().value;
      if (!child) {
        if (!canRead) break;
        // A maximum-width ID and size occupy twelve bytes. More data cannot
        // repair a malformed header or a truncated last child.
        if (available - local >= 12 || base + available >= segmentEnd) return;
        base = scanned;
        header = yield { start: base, end: base + Math.min(12, segmentEnd - base) - 1 };
        continue;
      }
      const offset = scanned;
      if (child.id === SEGMENT_ID || child.id === EBML_HEADER_ID) return;
      const next = base + child.start + child.size;
      if (child.size === Infinity ? child.id !== CLUSTER_ID
        : !Number.isSafeInteger(next) || segmentEnd !== undefined && next > segmentEnd) return;
      if (canRead && !child.complete && (child.id === TRACKS_ID || child.id === INFO_ID || child.id === SEEK_HEAD_ID)) {
        // The probe may overlap the prefix. Retain the proven element header
        // and request only the missing part, under the same media validator.
        const partial = header.subarray(child.offset, child.end);
        const tail = yield { start: base + child.end, end: next - 1 };
        header = new Uint8Array(partial.length + tail.length);
        header.set(partial);
        header.set(tail, partial.length);
        base = offset;
        child = { ...child, offset: 0, start: child.start - child.offset, end: header.length, complete: true };
      }
      scanned = canRead && !child.complete && child.id !== CLUSTER_ID ? next : base + child.end;
      if (segmentElements.has(child.id)) boundaries.add(offset);
      if (child.id === INFO_ID && child.complete) {
        let end = child.start;
        for (const field of ebmlElements(header, child)) {
          if (!field.complete) return;
          end = field.end;
          if (field.id === TIMESTAMP_SCALE_ID) {
            const parsed = readUint(header, field);
            if (!parsed || scaleSeen) return;
            scaleSeen = true;
            timestampScaleNs = parsed;
          }
        }
        if (end !== child.end) return;
      } else if (child.id === SEEK_HEAD_ID && child.complete) {
        let end = child.start;
        for (const seek of ebmlElements(header, child)) {
          if (!seek.complete) return;
          end = seek.end;
          if (seek.id !== SEEK_ID) continue;
          let targetId: number | undefined, pos: number | undefined;
          let fieldEnd = seek.start;
          for (const field of ebmlElements(header, seek)) {
            if (!field.complete) return;
            fieldEnd = field.end;
            if (field.id === SEEK_TARGET_ID) {
              if (targetId !== undefined || field.size !== 4) return;
              targetId = readUint(header, field);
            } else if (field.id === SEEK_POSITION_ID) {
              if (pos !== undefined) return;
              pos = readUint(header, field);
              if (pos === undefined) return;
            }
          }
          if (fieldEnd !== seek.end || targetId === undefined || pos === undefined) return;
          const offset = root.start + pos;
          if (!Number.isSafeInteger(offset) || segmentEnd !== undefined && offset >= segmentEnd) return;
          if (segmentElements.has(targetId)) boundaries.add(offset);
          if (targetId === CUES_ID) {
            if (cuesOffset !== undefined && cuesOffset !== offset) return;
            cuesOffset = offset;
          }
        }
        if (end !== child.end) return;
      } else if (child.id === CUES_ID) {
        if (cuesOffset !== undefined && cuesOffset !== offset) return;
        cuesOffset = offset;
        if (child.complete) cuesInline = header.subarray(child.start, child.end);
      } else if (child.id === TRACKS_ID && child.complete) {
        if (tracks) return;
        tracks = [];
        let trackEnd = child.start;
        for (const entry of ebmlElements(header, child)) {
          if (!entry.complete) return;
          trackEnd = entry.end;
          if (entry.id !== TRACK_ENTRY_ID) continue;
          let number: number | undefined, type: number | undefined;
          let timestampScale: number | undefined, codecDelayNs: number | undefined;
          let lacing: boolean | undefined;
          let end = entry.start;
          for (const field of ebmlElements(header, entry)) {
            if (!field.complete) return;
            end = field.end;
            if (field.id === TRACK_NUMBER_ID) {
              if (number !== undefined || !(number = readUint(header, field))) return;
            } else if (field.id === TRACK_TYPE_ID) {
              if (type !== undefined || !(type = readUint(header, field))) return;
            } else if (field.id === FLAG_LACING_ID) {
              const flag = readUint(header, field);
              if (lacing !== undefined || flag !== 0 && flag !== 1) return;
              lacing = flag === 1;
            } else if (field.id === TRACK_TIMESTAMP_SCALE_ID) {
              if (timestampScale !== undefined || (field.size !== 4 && field.size !== 8)) return;
              const value = new DataView(header.buffer, header.byteOffset + field.start, field.size);
              timestampScale = field.size === 4 ? value.getFloat32(0) : value.getFloat64(0);
              if (!Number.isFinite(timestampScale) || timestampScale <= 0) return;
            } else if (field.id === CODEC_DELAY_ID) {
              if (codecDelayNs !== undefined) return;
              codecDelayNs = readUint(header, field);
              if (codecDelayNs === undefined) return;
            }
          }
          if (!number || !type || end !== entry.end) return;
          tracks.push({ number, type, ...(lacing === undefined ? {} : { lacing }), ...(timestampScale === undefined ? {} : { timestampScale }),
            ...(codecDelayNs === undefined ? {} : { codecDelayNs }) });
        }
        if (trackEnd !== child.end) return;
      } else if (child.id === CLUSTER_ID) {
        clusterOffsets.push(offset);
      }
      if (!child.complete && scanned !== next) break;
    }
    if ((root.complete || fileSize === prefix.length) && scanned !== root.end) return;
    return { segmentDataOffset: root.start, ...(segmentEnd === undefined ? {} : { segmentEnd }),
      timestampScaleNs, cuesOffset, cuesInline, boundaries: [...boundaries].sort((a, b) => a - b),
      ...(tracks?.length ? { tracks } : {}), clusterOffsets, ...(clusterOffsets.length ? { firstCluster: clusterOffsets[0] } : {}) };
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
  segmentEnd = Infinity,
): MatroskaCueEntry[] {
  if (!Number.isSafeInteger(segmentDataOffset) || segmentDataOffset < 0
    || !Number.isSafeInteger(timestampScaleNs) || timestampScaleNs <= 0
    || segmentEnd !== Infinity && (!Number.isSafeInteger(segmentEnd) || segmentEnd <= segmentDataOffset)) return [];
  let bounds: Bounds = { start: 0, end: bytes.length };
  const first = ebmlElements(bytes).next().value;
  if (first?.id === CUES_ID) {
    if (!first.complete || first.end !== bytes.length) return [];
    bounds = first;
  }
  // Dropping one malformed entry could extend an unknown-size Cluster into
  // its sibling or remove a required relative block position from validation.
  const entries: MatroskaCueEntry[] = [];
  let end = bounds.start;
  for (const point of ebmlElements(bytes, bounds)) {
    if (!point.complete) return [];
    end = point.end;
    if (point.id !== CUE_POINT_ID) continue;
    let cueTime: number | undefined;
    const positions: Omit<MatroskaCueEntry, 'timeSeconds'>[] = [];
    let fieldEnd = point.start;
    for (const field of ebmlElements(bytes, point)) {
      if (!field.complete) return [];
      fieldEnd = field.end;
      if (field.id === CUE_TIME_ID) {
        if (cueTime !== undefined) return [];
        cueTime = readUint(bytes, field);
        if (cueTime === undefined) return [];
      } else if (field.id === CUE_TRACK_POSITIONS_ID) {
        let trackNumber: number | undefined;
        let clusterPos: number | undefined;
        let relativePosition: number | undefined;
        let positionEnd = field.start;
        for (const item of ebmlElements(bytes, field)) {
          if (!item.complete) return [];
          positionEnd = item.end;
          if (item.id === CUE_TRACK_ID) {
            if (trackNumber !== undefined || !(trackNumber = readUint(bytes, item))) return [];
          } else if (item.id === CUE_CLUSTER_POSITION_ID) {
            if (clusterPos !== undefined) return [];
            clusterPos = readUint(bytes, item);
            if (clusterPos === undefined) return [];
          } else if (item.id === CUE_RELATIVE_POSITION_ID) {
            if (relativePosition !== undefined) return [];
            relativePosition = readUint(bytes, item);
            if (relativePosition === undefined) return [];
          }
        }
        if (!trackNumber || clusterPos === undefined || positionEnd !== field.end) return [];
        const clusterOffset = segmentDataOffset + clusterPos;
        if (!Number.isSafeInteger(clusterOffset) || clusterOffset >= segmentEnd) return [];
        if (relativePosition !== undefined && (!Number.isSafeInteger(clusterOffset + relativePosition)
          || relativePosition >= segmentEnd - clusterOffset - 5)) return [];
        positions.push({ trackNumber, clusterOffset, relativePosition });
      }
    }
    if (fieldEnd !== point.end || cueTime === undefined || !positions.length) return [];
    const timeSeconds = (cueTime * timestampScaleNs) / 1e9;
    for (const pos of positions) entries.push({ timeSeconds, ...pos });
  }
  if (end !== bounds.end) return [];
  return entries.sort((a, b) => a.timeSeconds - b.timeSeconds || a.clusterOffset - b.clusterOffset);
}

export interface CueByteRange {
  timeSeconds: number;
  start: number;
  end: number;
  relativePosition?: number;
}

export interface IndexedBlock { track: number; time?: number }
export interface TrackClock { scale: number; delayTicks: number; lacing?: boolean }

// The signed Block offset uses track ticks. Cluster timestamps and CueTime use Segment ticks.
function segmentDelta(delta: number, clock?: TrackClock) {
  return clock ? Math.round(delta * clock.scale - clock.delayTicks) : delta;
}

function invalidGroupChild(id: number) {
  return id === 0xa2 || id === 0xaf || segmentElements.has(id) || clusterChildren.has(id);
}

// Only SimpleBlock carries an explicit keyframe bit (RFC 9559, section 10).
function reservedBlockFlags(id: number, flags: number) {
  return flags & (id === 0xa3 ? 0x70 : 0xf0);
}

export function isSegmentElement(id: number) { return segmentElements.has(id); }

/** Both timing and dependencies can follow the Block. Keep an invalid duration
 * distinct from an absent one so a different language can still be selected. */
export function matroskaBlockGroup(bytes: Uint8Array, group: EbmlElement, limit = 131072) {
  if (!group.complete || group.id !== 0xa0) return;
  let block: EbmlElement | undefined, end = group.start, count = 0;
  let duration: number | undefined = 0, timed = false, independent = true;
  for (const field of ebmlElements(bytes, group)) {
    if (!field.complete || invalidGroupChild(field.id) || ++count > limit) return;
    if (field.id === 0xa1) {
      if (block) return;
      block = field;
    } else if (field.id === 0x9b) {
      duration = timed ? undefined : readUint(bytes, field);
      timed = true;
    } else if (field.id === 0xfb || field.id === 0xa4) independent = false;
    end = field.end;
  }
  if (end === group.end && block) return { block, duration, independent, count };
}

const maxSparseGaps = 16384;

// Each six-byte sparse map entry replaces at least a two-byte source
// element. Short Voids can make a valid encoded window larger than its
// source, even when the Cluster header uses the same width. At least
// two bytes belong to the mandatory Timestamp, never to a gap.
export function maxEncodedClusterBytes(payloadSize: number, sparse: boolean) {
  const gaps = sparse ? Math.min(maxSparseGaps, Math.floor(Math.max(0, payloadSize - 2) / 2)) : 0;
  return 12 + payloadSize + gaps * 4;
}

/** Check the entire response before a decoder can observe a partial block or a different track. */
export function validateClusterPayload(payload: Uint8Array, size: number, cues: ReadonlyMap<number, IndexedBlock> | undefined,
  keep: ReadonlySet<number>, videoTimes?: ReadonlyMap<number, ReadonlySet<number>>, clocks?: ReadonlyMap<number, TrackClock>) {
  const remaining = new Map(cues);
  const gaps: { start: number; end: number; length: number }[] = [];
  let timestamp: number | undefined;
  let requiredTimestamp: number | undefined;
  const deltas = new Map<number, Set<number>>();
  const view = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
  let encoded = 0, position = 0, count = 0;
  function matchCue(at: number, track: number, delta: number) {
    const cue = remaining.get(at);
    if (!cue || cue.track !== track) return;
    if (cue.time !== undefined) {
      // The Cluster timestamp can follow its blocks. Every positioned cue must
      // imply the same timestamp, even if other frames have the expected times.
      requiredTimestamp ??= cue.time - delta;
      if (requiredTimestamp !== cue.time - delta) throw Error('Mismatched indexed video frame');
    }
    remaining.delete(at);
  }
  for (const element of ebmlElements(payload)) {
    // Filtering invalidates Position, PrevSize and the Cluster's CRC-32.
    // A direct Void is reserved for offset records in sparse responses.
    if (!element.complete || segmentElements.has(element.id) || element.id === 0xa1 || element.id === 0xa2 || element.id === 0x9b
      || element.id === 0xa7 || element.id === 0xab || element.id === 0xbf || (!cues && element.id === 0xec)
      || element.id === 0xaf || ++count > 131072) throw Error('Invalid Cluster child');
    encoded = element.end;
    if (cues && element.id === 0xec) {
      // Only direct children are gap records. A nested Void belongs to the retained block.
      const length = readUint(payload, element);
      if (element.size !== 4 || element.start !== element.offset + 2 || !length || length < 2
        || length > size - position || gaps.length >= maxSparseGaps) throw Error('Invalid sparse Cluster gap');
      gaps.push({ start: element.offset, end: element.end, length });
      position += length;
      continue;
    }
    if (element.id === 0xe7) {
      if (timestamp !== undefined) throw Error('Duplicate Cluster timestamp');
      timestamp = readUint(payload, element);
      if (timestamp === undefined) throw Error('Invalid Cluster timestamp');
    }
    if (element.id === 0xa0 || element.id === 0xa3) {
      let block: EbmlElement | undefined;
      if (element.id === 0xa3) block = element;
      else {
        const group = matroskaBlockGroup(payload, element, 131072 - count);
        if (!group || group.duration === undefined) throw Error('Invalid BlockGroup');
        block = group.block;
        count += group.count;
      }
      const track = block && readVint(payload, block.start, block.end, 'number');
      if (!block || !track || track.next + 3 >= block.end || !keep.has(track.value)) throw Error('Unexpected Cluster track');
      const clock = clocks?.get(track.value);
      const flags = payload[track.next + 2]!;
      if (reservedBlockFlags(block.id, flags)) throw Error('Reserved Cluster block flags');
      const lace = (flags >> 1) & 3;
      if (lace && (clock?.lacing === false || !firstBlockFrame(payload, track.next + 3, block.end, lace))) {
        throw Error('Invalid Cluster frame lacing');
      }
      const delta = segmentDelta(view.getInt16(track.next), clock);
      if (!Number.isSafeInteger(delta)) throw Error('Invalid Block timestamp');
      if (videoTimes?.has(track.value)) {
        let seen = deltas.get(track.value);
        if (!seen) deltas.set(track.value, seen = new Set());
        seen.add(delta);
      }
      matchCue(position, track.value, delta);
      if (element !== block) matchCue(position + block.offset - element.offset, track.value, delta);
    }
    position += element.end - element.offset;
    if (position > size) throw Error('Cluster exceeded its source size');
  }
  if (timestamp === undefined || remaining.size || encoded !== payload.length || cues && position !== size) throw Error('Cluster does not match the source index');
  if (requiredTimestamp !== undefined && timestamp !== requiredTimestamp) throw Error('Mismatched indexed video frame');
  if (videoTimes) for (const [track, times] of videoTimes) {
    const seen = deltas.get(track);
    for (const time of times) if (!seen?.has(time - timestamp)) throw Error('Missing indexed video frame');
  }
  return gaps;
}

function independentBlock(bytes: Uint8Array, group: EbmlElement) {
  const parsed = matroskaBlockGroup(bytes, group);
  if (parsed?.independent && parsed.duration !== undefined) return parsed.block;
}

function firstBlockFrame<T extends ArrayBufferLike>(bytes: Uint8Array<T>, start: number, end: number, lacing: number) {
  if (!lacing) return bytes.subarray(start, end);
  const count = bytes[start++]! + 1;
  if (count < 2) return;
  if (lacing === 2) {
    const length = (end - start) / count;
    if (Number.isInteger(length) && length > 0) return bytes.subarray(start, start + length);
    return;
  }
  // Xiph records each length. EBML records the first length followed by signed deltas.
  let first = 0, length = 0, total = 0;
  for (let i = 0; i < count - 1; i++) {
    if (lacing === 1) {
      length = 0;
      let byte: number;
      do {
        if (start >= end) return;
        byte = bytes[start++]!;
        length += byte;
      } while (byte === 255);
    } else {
      const field = readVint(bytes, start, end, i ? 'delta' : 'number');
      if (!field) return;
      start = field.next;
      length += field.value;
    }
    if (length <= 0 || length > end - start - total) return;
    if (i === 0) first = length;
    total += length;
  }
  if (total < end - start) return bytes.subarray(start, start + first);
}

/** Read one complete video keyframe from a possibly truncated Cluster. */
export function matroskaCuePacket<T extends ArrayBufferLike>(bytes: Uint8Array<T>, range: CueByteRange, track: number,
  timestampScaleNs: number, clock?: TrackClock) {
  const cluster = ebmlElements(bytes).next().value;
  if (cluster?.id !== CLUSTER_ID) return;
  const position = range.relativePosition === undefined ? undefined : cluster.start + range.relativePosition;
  const cueTicks = Math.round(range.timeSeconds * 1e9 / timestampScaleNs);
  let timestamp: number | undefined;
  for (const element of ebmlElements(bytes, cluster)) {
    if (!element.complete || segmentElements.has(element.id)) return;
    if (element.id === 0xe7) {
      timestamp = readUint(bytes, element);
      break;
    }
  }
  if (timestamp === undefined) return;
  for (const element of ebmlElements(bytes, cluster)) {
    if (!element.complete || segmentElements.has(element.id)) break;
    if (element.id !== 0xa3 && element.id !== 0xa0) continue;
    if (position !== undefined && (position < element.offset || position >= element.end)) continue;
    const block = element.id === 0xa0 ? independentBlock(bytes, element) : element;
    if (!block || (position !== undefined && position !== element.offset && position !== block.offset)) continue;
    const number = readVint(bytes, block.start, block.end, 'number');
    if (number?.value !== track) continue;
    const timeAt = number.next;
    if (timeAt + 3 >= block.end) continue;
    const flags = bytes[timeAt + 2]!;
    // Invisible frames may maintain decoder state but are not thumbnails.
    if (reservedBlockFlags(block.id, flags) || (flags & 8)) continue;
    if (element.id === 0xa3 && !(flags & 0x80)) continue;
    const delta = new DataView(bytes.buffer, bytes.byteOffset + timeAt, 2).getInt16(0);
    if (timestamp + segmentDelta(delta, clock) !== cueTicks) continue;
    const lace = (flags >> 1) & 3;
    if (lace && clock?.lacing === false) return;
    return firstBlockFrame(bytes, timeAt + 3, block.end, lace);
  }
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
  if (!Number.isFinite(targetSeconds) || targetSeconds < 0 || !Number.isSafeInteger(fileSize) || fileSize <= 0) return;
  const list = options.preferredTrack !== undefined
    ? cues.filter(c => c.trackNumber === options.preferredTrack)
    : cues;
  let low = 0, high = list.length - 1, best = -1;
  while (low <= high) {
    const mid = (low + high) >> 1;
    if (list[mid]!.timeSeconds <= targetSeconds) { best = mid; low = mid + 1; }
    else high = mid - 1;
  }
  const cue = list[best];
  if (!cue || !Number.isSafeInteger(cue.clusterOffset) || cue.clusterOffset < 0 || cue.clusterOffset >= fileSize) return;
  const minWindow = options.minWindowBytes ?? 256 * 1024;
  const maxWindow = Math.min(options.maxWindowBytes ?? 512 * 1024, 512 * 1024);
  if (!Number.isSafeInteger(minWindow) || minWindow <= 0 || !Number.isSafeInteger(maxWindow) || maxWindow <= 0) return;
  const nextOffset = list[best + 1]?.clusterOffset;
  const limit = nextOffset !== undefined && nextOffset > cue.clusterOffset ? nextOffset : fileSize;
  const span = Math.min(maxWindow, Math.max(minWindow, limit - cue.clusterOffset,
    cue.relativePosition === undefined ? 0 : cue.relativePosition + minWindow));
  const end = Math.min(fileSize - 1, cue.clusterOffset + span - 1);
  return { timeSeconds: cue.timeSeconds, start: cue.clusterOffset, end,
    ...(cue.relativePosition === undefined ? {} : { relativePosition: cue.relativePosition }) };
}

export interface CuesThumbnailSchedulerOptions<TFrame> {
  cues: readonly MatroskaCueEntry[];
  fileSize: number;
  preferredTrack?: number;
  debounceMs?: number;
  minIntervalMs?: number;
  maxLatencyMs?: number;
  maxCacheEntries?: number;
  isBuffered?: (seconds: number) => boolean;
  /** undefined permits a remote probe. null is a local miss that must not use the network. */
  readBuffered?: (range: CueByteRange, signal: AbortSignal) => Promise<TFrame | null | undefined>;
  fetchRange: (range: CueByteRange, signal: AbortSignal) => Promise<{ status: number; frame: TFrame | null }>;
  onFrame: (timeSeconds: number, frame: TFrame, targetSeconds: number) => void;
  now?: () => number;
  schedule?: (fn: () => void, ms: number) => unknown;
  cancelSchedule?: (handle: unknown) => void;
}

/**
 * Tier-2 opportunistic thumbnail scheduler over Matroska Cues:
 * - Zero extra requests for already-buffered or cached positions.
 * - Debounces pointer hovers (>= 220 ms) before issuing a single bounded micro-Range request.
 * - Hovering over a different keyframe aborts the previous request immediately.
 * - Positions mapped to one keyframe share the buffered lookup, transfer and decoder.
 * - Silent circuit breaker when latency exceeds 800 ms, server rate-limits (429/503), or Cues are missing.
 */
export function createCuesThumbnailScheduler<TFrame>(options: CuesThumbnailSchedulerOptions<TFrame>) {
  const debounceMs = options.debounceMs ?? 220;
  const minIntervalMs = options.minIntervalMs ?? 500;
  const maxLatencyMs = options.maxLatencyMs ?? 800;
  const maxCache = options.maxCacheEntries ?? 64;
  const now = options.now ?? (() => performance.now());
  const schedule = options.schedule ?? ((fn: () => void, ms: number) => setTimeout(fn, ms));
  const cancelSchedule = options.cancelSchedule ?? ((handle: unknown) => clearTimeout(handle as ReturnType<typeof setTimeout>));
  const cues = options.preferredTrack === undefined ? options.cues : options.cues.filter(cue => cue.trackNumber === options.preferredTrack);
  const cache = new Map<number, TFrame | null>();
  let timer: unknown;
  let deadline: unknown;
  type PendingCue = {
    controller: AbortController;
    key: number;
    target: number;
    dispatchAfter: number;
    fetching: boolean;
    dispatch: () => void;
  };
  let active: PendingCue | undefined;
  let tripped = cues.length === 0;
  let closed = false;
  let requestCount = 0;
  let lastRequest = -Infinity;

  function cancelPending() {
    if (timer !== undefined) { cancelSchedule(timer); timer = undefined; }
    if (deadline !== undefined) { cancelSchedule(deadline); deadline = undefined; }
    if (active) { active.controller.abort(); active = undefined; }
  }

  function hover(targetSeconds: number): TFrame | undefined {
    if (closed) return;
    const candidate = lookupCueByteRange(cues, targetSeconds, options.fileSize);
    if (!candidate) { cancelPending(); return; }
    const range = candidate;
    // Several video cues may share the same Cluster offset.
    const key = range.timeSeconds, cached = cache.get(key);
    if (active && active.key === key && !active.controller.signal.aborted && cached == null
      && !(active.fetching && (options.isBuffered?.(targetSeconds) || options.isBuffered?.(key)))) {
      if (active.target === targetSeconds) return;
      active.target = targetSeconds;
      // Motion must still settle for the full debounce before the first byte
      // request. Once dispatched, keep its original deadline and reuse its result.
      if (!active.fetching) {
        active.dispatchAfter = Math.max(now() + debounceMs, lastRequest + minIntervalMs);
        if (timer !== undefined) {
          cancelSchedule(timer);
          timer = undefined;
          active.dispatch();
        }
      }
      return;
    }
    cancelPending();
    if (cached != null) {
      cache.delete(key);
      cache.set(key, cached);
      return cached;
    }
    // CueRelativePosition is measured after the Cluster's 4-byte ID and size field.
    const reachable = range.relativePosition === undefined || range.relativePosition + 5 <= range.end - range.start;
    const controller = new AbortController();
    const pending: PendingCue = { controller, key, target: targetSeconds, fetching: false, dispatch: remote,
      dispatchAfter: Math.max(now() + debounceMs, lastRequest + minIntervalMs) };
    const canFetch = () => reachable && !tripped && cached !== null && !options.isBuffered?.(pending.target) && !options.isBuffered?.(key);
    if (!options.readBuffered && !canFetch()) return;

    active = pending;
    const { signal } = controller;
    function done() {
      if (active !== pending) return;
      if (deadline !== undefined) cancelSchedule(deadline);
      deadline = undefined;
      active = undefined;
    }
    function deliver(frame: TFrame | null) {
      cache.delete(key);
      if (cache.size >= maxCache) {
        const oldest = cache.keys().next();
        if (!oldest.done) cache.delete(oldest.value);
      }
      cache.set(key, frame);
      if (frame !== null) options.onFrame(key, frame, pending.target);
    }
    async function request() {
      try {
        if (signal.aborted || !canFetch()) return;
        pending.fetching = true;
        lastRequest = now();
        requestCount++;
        deadline = schedule(() => { tripped = true; controller.abort(); done(); }, maxLatencyMs);
        const result = await options.fetchRange(range, signal);
        if (signal.aborted) return;
        if (result.status !== 206 || now() - lastRequest > maxLatencyMs) { tripped = true; return; }
        deliver(result.frame);
      } catch {
        if (!signal.aborted) tripped = true;
      } finally { done(); }
    }
    function remote() {
      if (signal.aborted || !canFetch()) { done(); return; }
      timer = schedule(() => {
        timer = undefined;
        if (signal.aborted) return;
        // The demuxer can reach this Cluster while the pointer settles.
        const due = pending.dispatchAfter;
        void local(() => {
          if (pending.dispatchAfter > due && now() < pending.dispatchAfter) remote();
          else void request();
        });
      }, Math.max(0, pending.dispatchAfter - now()));
    }
    async function local(miss: () => void) {
      if (!options.readBuffered) { miss(); return; }
      deadline = schedule(() => { controller.abort(); done(); }, maxLatencyMs);
      try {
        const frame = await options.readBuffered(range, signal);
        if (signal.aborted) return;
        if (deadline !== undefined) cancelSchedule(deadline);
        deadline = undefined;
        if (frame === undefined) { miss(); return; }
        // A null packet means this cluster is cached but has no decodable frame.
        if (frame !== null) deliver(frame);
        done();
      } catch { done(); }
    }
    // A cached packet never waits behind the remote debounce or its rate limiter.
    void local(remote);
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
