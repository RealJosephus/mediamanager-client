import { av1ContentCodec, hevcContentCodec, vp9ContentCodec } from './mp4-video-codec.ts';
import { standaloneAudioType } from './standalone-audio.ts';
import type { PlaybackChapter } from './chapters.ts';

interface Box { type: string; data: number; end: number }
interface Tracks { codecs: string[]; video: boolean; audioTrackCount: number; chapters?: PlaybackChapter[] }
const ascii = new TextDecoder('ascii');
const hex = (n: number) => n.toString(16).padStart(2, '0');

function mp4Chapters(data: Uint8Array): PlaybackChapter[] | undefined {
  const version = data[0];
  if (version !== 0 && version !== 1) return;
  let offset = version === 1 ? 8 : 4;
  const count = data[offset++];
  if (!count) return;
  const fields = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const utf8 = new TextDecoder(), chapters: PlaybackChapter[] = [];
  for (let i = 0; i < count; i++) {
    if (offset + 9 > data.length) return;
    const start = Number(fields.getBigUint64(offset)) / 10_000_000;
    const length = data[offset + 8]!;
    offset += 9;
    if (offset + length > data.length) return;
    chapters.push({ start, title: utf8.decode(data.subarray(offset, offset + length)).trim() });
    offset += length;
  }
  return chapters.sort((a, b) => a.start - b.start);
}

/** Skip media payloads and sample tables, including when moov follows a multi-gigabyte mdat. */
async function mp4Tracks(file: Blob): Promise<Tracks | undefined> {
  let remaining = 512;
  const bytes = async (start: number, end: number) => new Uint8Array(await file.slice(start, end).arrayBuffer());
  async function* boxes(start: number, end: number): AsyncGenerator<Box> {
    while (start + 8 <= end && remaining-- > 0) {
      const header = await bytes(start, Math.min(start + 16, end));
      const view = new DataView(header.buffer);
      let size = view.getUint32(0), head = 8;
      if (size === 1) {
        if (header.length < 16) return;
        size = Number(view.getBigUint64(8)); head = 16;
      } else if (size === 0) size = end - start;
      if (!Number.isSafeInteger(size) || size < head || size > end - start) return;
      yield { type: ascii.decode(header.subarray(4, 8)), data: start + head, end: start + size };
      start += size;
    }
  }
  async function find(parent: Box, type: string) {
    for await (const child of boxes(parent.data, parent.end)) if (child.type === type) return child;
  }
  async function prefix(parent: Box, tag: string, length: number) {
    const box = await find(parent, tag);
    if (box && box.end - box.data >= length) return bytes(box.data, box.data + length);
  }
  const moov = await find({ type: '', data: 0, end: file.size }, 'moov');
  if (!moov) return;
  const tracks: Tracks = { codecs: [], video: false, audioTrackCount: 0 };
  let userData: Box | undefined;
  for await (const track of boxes(moov.data, moov.end)) {
    if (track.type === 'udta') userData = track;
    if (track.type !== 'trak') continue;
    const mdia = await find(track, 'mdia');
    const hdlr = mdia && await find(mdia, 'hdlr');
    if (!hdlr || hdlr.data + 12 > hdlr.end) return;
    const kind = ascii.decode(await bytes(hdlr.data + 8, hdlr.data + 12));
    if (kind !== 'soun' && kind !== 'vide') continue;
    const video = kind === 'vide';
    const minf = await find(mdia!, 'minf'), stbl = minf && await find(minf, 'stbl'), stsd = stbl && await find(stbl, 'stsd');
    if (!stsd || stsd.data + 8 > stsd.end) return;
    let entries = 0;
    for await (const entry of boxes(stsd.data + 8, stsd.end)) {
      entries++;
      let codec = entry.type;
      if (codec === 'avc1' || codec === 'avc3') {
        const config = await find({ ...entry, data: entry.data + 78 }, 'avcC');
        if (!config || config.data + 4 > config.end) return;
        const avc = await bytes(config.data, config.data + 4);
        if (avc[0] !== 1) return;
        codec += '.' + Array.from(avc.subarray(1), hex).join('');
      } else if (codec === 'dvh1' || codec === 'dvhe') {
        const children = { ...entry, data: entry.data + 78 };
        const config = await find(children, 'dvcC') ?? await find(children, 'dvvC');
        if (!config || config.data + 5 > config.end) return;
        const dv = await bytes(config.data, config.data + 5);
        const profile = dv[2]! >> 1, level = ((dv[2]! & 1) << 5) | (dv[3]! >> 3);
        if (dv[0] !== 1 || !profile || !level) return;
        codec += '.' + String(profile).padStart(2, '0') + '.' + String(level).padStart(2, '0');
      } else if (codec === 'mp4a') {
        const esds = await find({ ...entry, data: entry.data + 28 }, 'esds');
        if (!esds || esds.end - esds.data > 8192) return;
        const aac = aacObjectType(await bytes(esds.data + 4, esds.end));
        if (!aac) return;
        codec = 'mp4a.40.' + aac;
      } else if (codec === 'fLaC' || codec === 'alac') {
        if (video) return;
        const flac = codec === 'fLaC';
        const config = await prefix({ ...entry, data: entry.data + 28 }, flac ? 'dfLa' : 'alac', flac ? 42 : 28);
        if (!config) return;
        const fields = new DataView(config.buffer);
        if (fields.getUint32(0) !== 0) return;
        if (flac) {
          // A dfLa full box starts with a 34-byte STREAMINFO block.
          if ((fields.getUint32(4) & 0x7fffffff) !== 34) return;
        } else if (!fields.getUint32(4) || config[8] !== 0 || !config[13] || !fields.getUint32(24)) return;
      } else if (codec === 'hvc1' || codec === 'hev1' || codec === 'vp09' || codec === 'av01') {
        const children = { ...entry, data: entry.data + 78 };
        let specified: string | undefined;
        if (codec === 'av01') {
          const record = await prefix(children, 'av1C', 4), color = await prefix(children, 'colr', 11);
          if (record) specified = av1ContentCodec(record, color && ascii.decode(color.subarray(0, 4)) === 'nclx' ? color : undefined);
        } else if (codec === 'vp09') {
          const record = await prefix(children, 'vpcC', 12);
          if (record) specified = vp9ContentCodec(record);
        } else {
          const record = await prefix(children, 'hvcC', 23);
          if (record) specified = hevcContentCodec(codec, record);
        }
        if (!specified) return;
        codec = specified;
      } else if (!['Opus', 'ac-3', 'ec-3'].includes(codec)) return;
      tracks.codecs.push(codec);
    }
    if (!entries || entries !== new DataView((await bytes(stsd.data + 4, stsd.data + 8)).buffer).getUint32(0)) return;
    if (video) tracks.video = true; else tracks.audioTrackCount++;
  }
  if (remaining <= 0 || !tracks.codecs.length) return;
  const chpl = userData && await find(userData, 'chpl');
  // Both the chapter count and each UTF-8 title length fit in a single byte.
  if (chpl && chpl.end - chpl.data <= 9 + 255 * (9 + 255)) {
    tracks.chapters = mp4Chapters(await bytes(chpl.data, chpl.end));
  }
  return tracks;
}

function aacObjectType(data: Uint8Array) {
  let offset = 0, end = data.length;
  function descriptor(tag: number) {
    if (data[offset++] !== tag) return false;
    let size = 0;
    for (let i = 0; i < 4 && offset < end; i++) {
      const byte = data[offset++]!;
      size = size * 128 + (byte & 127);
      if (byte < 128) {
        if (offset + size > end) return false;
        end = offset + size;
        return true;
      }
    }
    return false;
  }
  if (!descriptor(3) || offset + 3 > end) return;
  offset += 2;
  const flags = data[offset++]!;
  if (flags & 128) offset += 2;
  if (flags & 64) { if (offset >= end) return; offset += 1 + data[offset]!; }
  if (flags & 32) offset += 2;
  if (!descriptor(4) || offset + 13 > end || data[offset] !== 0x40) return;
  offset += 13;
  if (!descriptor(5) || offset >= end) return;
  const first = data[offset++]!, type = first >> 3;
  if (type !== 31) return type;
  if (offset < end) return 32 + ((first & 7) << 3) + (data[offset]! >> 5);
}

function webmTracks(data: Uint8Array): Tracks | undefined {
  const codecs: Record<string, string> = { V_VP8: 'vp8', V_VP9: 'vp9', V_AV1: 'av01', A_OPUS: 'opus', A_VORBIS: 'vorbis' };
  const tracks: Tracks = { codecs: [], audioTrackCount: 0, video: false };
  function* elements(start: number, end: number) {
    let at = start;
    function vint(id: boolean) {
      if (!data[at] || at >= end) return;
      let mask = 128, width = 1;
      while (!(data[at]! & mask)) { mask >>= 1; width++; }
      if (width > (id ? 4 : 8) || at + width > end) return;
      let value = id ? data[at++]! : data[at++]! & (mask - 1);
      let unknown = !id && value === mask - 1;
      for (let i = 1; i < width; i++) {
        const byte = data[at++]!;
        value = value * 256 + byte; unknown &&= byte === 255;
      }
      return unknown ? Infinity : value;
    }
    while (at < end) {
      const id = vint(true), size = vint(false);
      if (id === undefined || size === undefined) return;
      yield { id, start: at, end: Math.min(end, at + size), complete: size <= end - at };
      at += size;
    }
  }
  let webm = false;
  for (const root of elements(0, data.length)) {
    if (root.id === 0x1a45dfa3) {
      for (const e of elements(root.start, root.end)) if (e.id === 0x4282) webm = ascii.decode(data.subarray(e.start, e.end)) === 'webm';
    } else if (root.id === 0x18538067 && webm) {
      for (const group of elements(root.start, root.end)) {
        if (group.id !== 0x1654ae6b || !group.complete) continue;
        for (const entry of elements(group.start, group.end)) {
          if (entry.id !== 0xae) continue;
          let type = 0, codec: string | undefined;
          for (const field of elements(entry.start, entry.end)) {
            if (field.id === 0x83 && field.end - field.start === 1) type = data[field.start]!;
            if (field.id === 0x86) codec = codecs[ascii.decode(data.subarray(field.start, field.end))];
          }
          if (type !== 1 && type !== 2) continue;
          if (!codec) return;
          if (type === 1) tracks.video = true; else tracks.audioTrackCount++;
          tracks.codecs.push(codec);
        }
        if (tracks.codecs.length) return tracks;
      }
    }
  }
}

export async function inspectLocalMedia(file: Blob): Promise<{
  contentType: string; hasAudio: boolean; audioTrackCount: number; chapters?: PlaybackChapter[];
} | undefined> {
  const head = new Uint8Array(await file.slice(0, 12).arrayBuffer());
  const webm = head.length >= 4 && new DataView(head.buffer).getUint32(0) === 0x1a45dfa3;
  if (!webm && ascii.decode(head.subarray(4, 8)) !== 'ftyp') {
    const contentType = await standaloneAudioType(file, head);
    if (contentType) return { hasAudio: true, audioTrackCount: 1, contentType };
    return;
  }
  const tracks = webm ? webmTracks(new Uint8Array(await file.slice(0, 65536).arrayBuffer()))
    : await mp4Tracks(file);
  if (tracks) return { hasAudio: tracks.audioTrackCount > 0, audioTrackCount: tracks.audioTrackCount,
    ...(tracks.chapters && { chapters: tracks.chapters }),
    contentType: (tracks.video ? 'video/' : 'audio/') + (webm ? 'webm' : 'mp4') + '; codecs="' + [...new Set(tracks.codecs)].join(',') + '"' };
}
