import { CLUSTER_ID, type EbmlElement as Element, ebmlElements, readUint, readVint } from './matroska-cues.ts';
import { BitmapTimeline, type BitmapPacket, type BitmapUpdate } from './embedded-bitmap.ts';
import { maxVobSubBytes } from './vobsub-index.ts';

interface BitmapStream {
  number: number;
  format: BitmapUpdate['format'];
  language?: string;
  name?: string;
  header?: Uint8Array<ArrayBuffer>;
  scale: number;
  delay: number;
  prefix?: Uint8Array;
  compressed?: boolean;
}

const segmentId = 0x18538067, tracksId = 0x1654ae6b, infoId = 0x1549a966;
const formats = new Map<string, BitmapUpdate['format']>([
  ['S_HDMV/PGS', 'pgs'], ['S_VOBSUB', 'vobsub'], ['S_DVBSUB', 'dvb'],
]);

function first(data: Uint8Array, root: Element | undefined, id: number) {
  for (const field of ebmlElements(data, root)) if (field.id === id) return field;
}

function readStream(bytes: Uint8Array, entry: Element) {
  function number(id: number) {
    const field = first(bytes, entry, id);
    return field && readUint(bytes, field);
  }
  function text(id: number) {
    const field = first(bytes, entry, id);
    if (!field?.complete || field.size > 4096) return;
    return new TextDecoder().decode(bytes.subarray(field.start, field.end)).replace(/\0+$/, '').trim();
  }
  const track = number(0xd7), format = formats.get(text(0x86) ?? '');
  if (!track || !format || number(0x83) !== 17) return;
  const header = first(bytes, entry, 0x63a2);
  if (header && (!header.complete || header.size > 4 * 1024 * 1024)) return;
  const item: BitmapStream = { number: track, format, language: text(0x22b59d) ?? text(0x22b59c),
    name: text(0x536e), scale: 1, delay: (number(0x56aa) ?? 0) / 1e6,
    header: header && bytes.slice(header.start, header.end) };
  const time = first(bytes, entry, 0x23314f);
  if (time) {
    const view = new DataView(bytes.buffer, bytes.byteOffset + time.start, time.size);
    item.scale = time.size === 4 ? view.getFloat32(0) : time.size === 8 ? view.getFloat64(0) : NaN;
    if (!Number.isFinite(item.scale) || item.scale <= 0) return;
  }
  const encodings = first(bytes, entry, 0x6d80);
  if (encodings) {
    let count = 0;
    for (const encoding of ebmlElements(bytes, encodings)) {
      if (encoding.id !== 0x6240) continue;
      const compression = first(bytes, encoding, 0x5034), scope = first(bytes, encoding, 0x5032);
      if (++count > 1 || !compression || scope && readUint(bytes, scope) !== 1) return;
      const algo = first(bytes, compression, 0x4254), settings = first(bytes, compression, 0x4255);
      const kind = algo ? readUint(bytes, algo) : 0;
      if (kind === 3 && settings?.complete) item.prefix = bytes.subarray(settings.start, settings.end);
      else if (kind === 0) item.compressed = true;
      else return;
    }
  }
  return item;
}

export function matroskaBitmaps(bytes: Uint8Array) {
  const segment = first(bytes, undefined, segmentId);
  const tracks = segment && first(bytes, segment, tracksId);
  const result: BitmapStream[] = [];
  if (!tracks?.complete) return result;
  for (const entry of ebmlElements(bytes, tracks)) {
    if (entry.id !== 0xae || !entry.complete) continue;
    const track = readStream(bytes, entry);
    if (track) result.push(track);
    if (result.length > 256) throw Error('Too many subtitle tracks');
  }
  return result.filter(entry => result.filter(other => other.number === entry.number).length === 1);
}

/** Read the track table without loading the complete sidecar on selection. */
export async function inspectBitmapSidecar(file: File, signal: AbortSignal) {
  const bytes = new Uint8Array(await file.slice(0, 4 * 1024 * 1024).arrayBuffer());
  signal.throwIfAborted();
  return matroskaBitmaps(bytes).map(({ number, name, language }) => ({ number, name, language }));
}

async function unpack(input: Uint8Array<ArrayBuffer>, track: BitmapStream, budget: number) {
  const limit = Math.min(budget, 4 * 1024 * 1024);
  if (track.compressed) {
    const reader = new Blob([input]).stream().pipeThrough(new DecompressionStream('deflate')).getReader();
    const parts: Uint8Array[] = [];
    let total = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if ((total += value.byteLength) > limit) throw Error('Oversized compressed subtitle');
        parts.push(value);
      }
    } finally { await reader.cancel(); }
    const result = new Uint8Array(total);
    let at = 0;
    for (const part of parts) { result.set(part, at); at += part.length; }
    return result;
  }
  if (input.length + (track.prefix?.length ?? 0) > limit) throw Error('Oversized subtitle packet');
  if (!track.prefix) return input;
  const bytes = new Uint8Array(input.length + track.prefix.length);
  bytes.set(track.prefix);
  bytes.set(input, track.prefix.length);
  return bytes;
}

/** Preserve a single selected MKS stream's original PTS and codec private
 * data. Cluster-relative block timestamps are signed. Subtitle BlockGroups
 * often carry the only copy of an explicit display duration. */
export async function matroskaBitmapTimeline(bytes: Uint8Array<ArrayBuffer>, number?: number) {
  const segment = first(bytes, undefined, segmentId);
  const choices = matroskaBitmaps(bytes);
  const track = number === undefined && choices.length === 1 ? choices[0] : choices.find(t => t.number === number);
  if (!segment || !track) throw Error('Unknown Matroska subtitle track');
  const info = first(bytes, segment, infoId), units = info && first(bytes, info, 0x2ad7b1);
  const scale = (units ? readUint(bytes, units) ?? 0 : 1e6) / 1e6;
  if (!scale || bytes.length > maxVobSubBytes) throw Error('Invalid Matroska subtitles');
  const packets: BitmapPacket[] = [];
  let budget = maxVobSubBytes, count = 0;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.length);
  const process = async (block: Element, time: number, duration: number) => {
    const id = readVint(bytes, block.start, block.end, 'number');
    if (!block.complete || !id || id.next + 3 >= block.end) throw Error('Invalid Matroska block');
    if (id.value !== track.number) return;
    if (bytes[id.next + 2]! & 6) throw Error('Invalid laced subtitle block');
    if (++count > 65536) throw Error('Too many bitmap packets');
    const data = await unpack(bytes.subarray(id.next + 3, block.end), track, budget);
    budget -= data.length;
    const relative = view.getInt16(id.next) * track.scale;
    packets.push({ time: Math.round((time + relative) * scale - track.delay), duration: Math.round(duration * scale * track.scale), data });
  };
  // Unknown-size streaming Clusters end at the next level-one element.
  let start = segment.start;
  while (start < segment.end) {
    const cluster = ebmlElements(bytes, { start, end: segment.end }).next().value;
    if (!cluster) throw Error('Malformed Matroska segment');
    start = cluster.end;
    if (cluster.id !== CLUSTER_ID) continue;
    let time: number | undefined;
    for (const child of ebmlElements(bytes, cluster)) {
      if (cluster.size === Infinity && [CLUSTER_ID, infoId, tracksId, 0x1c53bb6b, 0x114d9b74].includes(child.id)) {
        start = child.offset;
        break;
      }
      if (child.id === 0xe7) time = readUint(bytes, child);
      if (child.id !== 0xa3 && child.id !== 0xa0) continue;
      if (time === undefined) throw Error('Missing subtitle timestamp');
      const block = child.id === 0xa3 ? child : first(bytes, child, 0xa1);
      const duration = child.id === 0xa0 && first(bytes, child, 0x9b);
      if (block) await process(block, time, duration ? readUint(bytes, duration) ?? 0 : 0);
    }
  }
  const update: BitmapUpdate = { generation: 1, format: track.format, header: track.header, packets, ended: true, invalid: false };
  const timeline = new BitmapTimeline(update);
  const starts = timeline.push(update, 0);
  if (!starts.length) throw Error('Empty Matroska subtitle track');
  return { timeline, starts };
}
