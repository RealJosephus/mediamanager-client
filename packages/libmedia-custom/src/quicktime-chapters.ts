import type { PlaybackChapter } from './chapters.ts';

export interface Mp4Box { type: string; data: number; end: number }
interface Reader {
  bytes(start: number, end: number): Promise<Uint8Array>;
  boxes(start: number, end: number): AsyncIterable<Mp4Box>;
  find(parent: Mp4Box, type: string): Promise<Mp4Box | undefined>;
}
interface TextTrack { track: Mp4Box; media: Mp4Box }
type TimedChapter = PlaybackChapter & { end: number };
const maxSamples = 1024, maxTextBytes = 256 * 1024;
const utf8 = new TextDecoder(), utf16le = new TextDecoder('utf-16le'), utf16be = new TextDecoder('utf-16be');

async function fields(reader: Reader, box: Mp4Box | undefined, limit: number) {
  if (!box || box.end - box.data > limit) return;
  const data = await reader.bytes(box.data, box.end);
  return new DataView(data.buffer, data.byteOffset, data.byteLength);
}

// tkhd track ID and mdhd/mvhd timescale follow the two version-dependent timestamps.
async function afterTimestamps(reader: Reader, box: Mp4Box | undefined) {
  if (!box) return;
  const data = await fields(reader, { ...box, end: Math.min(box.end, box.data + 24) }, 24);
  if (!data || data.byteLength < 16) return;
  if (data.getUint8(0) === 0) return data.getUint32(12);
  if (data.getUint8(0) === 1 && data.byteLength >= 24) return data.getUint32(20);
}

async function table(reader: Reader, box: Mp4Box | undefined, width: number) {
  const data = await fields(reader, box, 8 + maxSamples * width);
  if (!data || data.byteLength < 8 || data.getUint32(0) !== 0) return;
  const count = data.getUint32(4);
  if (count && data.byteLength === 8 + count * width) return data;
}

function sampleSizes(data: DataView | undefined) {
  if (!data || data.byteLength < 12 || data.getUint32(0) !== 0) return;
  const fixed = data.getUint32(4), count = data.getUint32(8);
  if (!count || count > maxSamples || data.byteLength !== 12 + (fixed ? 0 : count * 4)) return;
  const sizes: number[] = [];
  let total = 0;
  for (let i = 0; i < count; i++) {
    const size = fixed || data.getUint32(12 + i * 4);
    if (size < 2 || size > maxTextBytes - total) return;
    total += size;
    sizes.push(size);
  }
  return sizes;
}

function sampleDurations(table: DataView, count: number) {
  const durations: number[] = [];
  for (let i = 8; i < table.byteLength; i += 8) {
    const repeat = table.getUint32(i);
    if (!repeat || repeat > count - durations.length) return;
    const delta = table.getUint32(i + 4);
    for (let j = 0; j < repeat; j++) durations.push(delta);
  }
  if (durations.length === count) return durations;
}

function samplesPerChunk(table: DataView, chunks: number) {
  if (table.getUint32(8) !== 1) return;
  const counts: number[] = [];
  for (let i = 8; i < table.byteLength; i += 12) {
    const first = table.getUint32(i), count = table.getUint32(i + 4);
    const next = i + 12 < table.byteLength ? table.getUint32(i + 12) : chunks + 1;
    if (next <= first || next > chunks + 1 || !count || table.getUint32(i + 8) !== 1) return;
    for (let chunk = first; chunk < next; chunk++) counts.push(count);
  }
  return counts;
}

async function isLocalText(reader: Reader, stsd: Mp4Box | undefined, minf: Mp4Box) {
  if (!stsd || stsd.end - stsd.data < 8) return false;
  const header = await fields(reader, { ...stsd, end: stsd.data + 8 }, 8);
  if (header?.getUint32(0) !== 0 || header.getUint32(4) !== 1) return false;
  for await (const entry of reader.boxes(stsd.data + 8, stsd.end)) {
    if ((entry.type !== 'text' && entry.type !== 'tx3g') || entry.end !== stsd.end || entry.end - entry.data < 8) return false;
    const sample = await fields(reader, { ...entry, end: entry.data + 8 }, 8);
    const dinf = await reader.find(minf, 'dinf'), dref = dinf && await reader.find(dinf, 'dref');
    if (!dref || dref.end - dref.data < 8) return false;
    const refHeader = await fields(reader, { ...dref, end: dref.data + 8 }, 8);
    const sampleRef = sample?.getUint16(6);
    if (!sampleRef || refHeader?.getUint32(0) !== 0 || sampleRef > refHeader.getUint32(4)) return false;
    let index = 0;
    for await (const ref of reader.boxes(dref.data + 8, dref.end)) {
      if (++index !== sampleRef) continue;
      if ((ref.type !== 'url ' && ref.type !== 'alis') || ref.end - ref.data < 4) return false;
      const flags = await fields(reader, { ...ref, end: ref.data + 4 }, 4);
      return flags?.getUint32(0) === 1;
    }
  }
  return false;
}

async function readSamples(reader: Reader, minf: Mp4Box, mediaData: Mp4Box[], scale: number) {
  const stbl = await reader.find(minf, 'stbl');
  if (!stbl) return;
  const boxes = new Map<string, Mp4Box>();
  for await (const box of reader.boxes(stbl.data, stbl.end)) boxes.set(box.type, box);
  if (boxes.has('ctts') || !await isLocalText(reader, boxes.get('stsd'), minf)) return;
  const wide = boxes.has('co64'), width = wide ? 8 : 4;
  const [sizeTable, times, mapping, offsets] = await Promise.all([
    fields(reader, boxes.get('stsz'), 12 + 4 * maxSamples), table(reader, boxes.get('stts'), 8),
    table(reader, boxes.get('stsc'), 12), table(reader, boxes.get(wide ? 'co64' : 'stco'), width),
  ]);
  const sizes = sampleSizes(sizeTable);
  if (!sizes || !times || !mapping || !offsets) return;
  const durations = sampleDurations(times, sizes.length), counts = samplesPerChunk(mapping, offsets.getUint32(4));
  if (!durations || !counts || counts.reduce((sum, n) => sum + n, 0) !== sizes.length) return;
  const chapters: TimedChapter[] = [];
  let sample = 0, timestamp = 0;
  for (const [chunk, count] of counts.entries()) {
    const field = 8 + chunk * width;
    const offset = wide ? Number(offsets.getBigUint64(field)) : offsets.getUint32(field);
    const length = sizes.slice(sample, sample + count).reduce((sum, size) => sum + size, 0);
    if (!Number.isSafeInteger(offset) || !mediaData.some(box => offset >= box.data && length <= box.end - offset)) return;
    const data = await reader.bytes(offset, offset + length);
    if (data.length !== length) return;
    let at = 0;
    for (let j = 0; j < count; j++, sample++) {
      const size = sizes[sample]!, textLength = (data[at]! << 8) | data[at + 1]!;
      if (textLength > size - 2) return;
      const text = data.subarray(at + 2, at + 2 + textLength);
      let decoder = utf8;
      if (text[0] === 0xff && text[1] === 0xfe) decoder = utf16le;
      if (text[0] === 0xfe && text[1] === 0xff) decoder = utf16be;
      const start = timestamp / scale;
      timestamp += durations[sample]!;
      chapters.push({ start, end: timestamp / scale, title: decoder.decode(text).trim() });
      at += size;
    }
  }
  return chapters;
}

async function applyEdits(reader: Reader, track: Mp4Box, movie: Mp4Box, scale: number, chapters: TimedChapter[]) {
  const edits = await reader.find(track, 'edts');
  if (!edits) return chapters;
  const data = await fields(reader, await reader.find(edits, 'elst'), 8 + 64 * 20);
  const movieScale = await afterTimestamps(reader, await reader.find(movie, 'mvhd'));
  if (!data || !movieScale || data.byteLength < 8 || data.getUint8(0) > 1) return;
  const wide = data.getUint8(0) === 1, width = wide ? 20 : 12, count = data.getUint32(4);
  if (!count || count > 64 || data.byteLength !== 8 + count * width) return;
  const result: TimedChapter[] = [];
  let presentation = 0;
  for (let i = 8; i < data.byteLength; i += width) {
    const duration = wide ? Number(data.getBigUint64(i)) : data.getUint32(i);
    const mediaTime = wide ? Number(data.getBigInt64(i + 8)) : data.getInt32(i + 4);
    if (!Number.isSafeInteger(presentation + duration) || !Number.isSafeInteger(mediaTime) || mediaTime < -1 ||
        data.getUint32(i + width - 4) !== 0x10000) return;
    if (mediaTime >= 0) {
      const from = mediaTime / scale, until = from + duration / movieScale;
      for (const chapter of chapters) {
        const start = Math.max(from, chapter.start), end = Math.min(until, chapter.end);
        if (start >= end) continue;
        if (result.length >= maxSamples) return;
        result.push({ title: chapter.title, start: presentation / movieScale + (start - from), end: presentation / movieScale + (end - from) });
      }
    }
    presentation += duration;
  }
  if (result.length) return result;
}

/** Follow chapter references from playable tracks. Read only the sample tables and their local text chunks. */
export async function quickTimeChapters(reader: Reader, size: number, movie: Mp4Box, playable: Mp4Box[], text: TextTrack[]) {
  const refs = new Set<number>();
  for (const track of playable) {
    const tref = await reader.find(track, 'tref');
    const ids = tref && await fields(reader, await reader.find(tref, 'chap'), 256);
    if (ids && ids.byteLength % 4 === 0) {
      for (let i = 0; i < ids.byteLength; i += 4) refs.add(ids.getUint32(i));
    }
  }
  if (!refs.size) return;
  const candidates = new Map<number, TextTrack>();
  for (const item of text) {
    const id = await afterTimestamps(reader, await reader.find(item.track, 'tkhd'));
    if (id && refs.has(id)) candidates.set(id, item);
  }
  if (!candidates.size) return;
  const data: Mp4Box[] = [];
  for await (const box of reader.boxes(0, size)) if (box.type === 'mdat') data.push(box);
  for (const id of refs) {
    const candidate = candidates.get(id);
    if (!candidate) continue;
    const { track, media } = candidate;
    const scale = await afterTimestamps(reader, await reader.find(media, 'mdhd')), minf = await reader.find(media, 'minf');
    if (!scale || !minf) continue;
    const chapters = await readSamples(reader, minf, data, scale);
    if (chapters) {
      const edited = await applyEdits(reader, track, movie, scale, chapters);
      if (edited) return edited;
    }
  }
}
