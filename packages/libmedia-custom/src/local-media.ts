import { fetchMediaResponse, rangeValidator, readMediaRange, type MediaVersion, type RangeHeaders } from '@mediamanager/host-core/media-range';
import { av1ContentCodec, hevcContentCodec, vp9ContentCodec } from './mp4-video-codec.ts';
import { quickTimeChapters, type Mp4Box as Box } from './quicktime-chapters.ts';
import { inspectStandaloneAudio } from './standalone-audio.ts';
import { webmTracks } from './webm-tracks.ts';
import type { PlaybackChapter } from './chapters.ts';

interface Tracks { codecs: string[]; video: boolean; audioTrackCount: number; subtitleDecoder?: true; chapters?: PlaybackChapter[] }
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

/** Probe codecs without loading their samples, including when moov follows a multi-gigabyte mdat. */
async function mp4Tracks(file: Pick<Blob, 'size'> & { slice(start: number, end: number): Pick<Blob, 'arrayBuffer'> }, chaptersOnly = false): Promise<Tracks | undefined> {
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
  const playable: Box[] = [], text: { track: Box; media: Box }[] = [];
  let userData: Box | undefined;
  for await (const track of boxes(moov.data, moov.end)) {
    if (track.type === 'udta') userData = track;
    if (track.type !== 'trak') continue;
    const mdia = await find(track, 'mdia');
    const hdlr = mdia && await find(mdia, 'hdlr');
    if (!mdia || !hdlr || hdlr.data + 12 > hdlr.end) return;
    const kind = ascii.decode(await bytes(hdlr.data + 8, hdlr.data + 12));
    if (kind === 'text' || kind === 'sbtl' || kind === 'subt') text.push({ track, media: mdia });
    if (!chaptersOnly && (kind === 'text' || kind === 'sbtl' || kind === 'subt' || kind === 'clcp')) {
      // A playable video MIME does not indicate support for its subtitle
      // tracks. Chapter-only QuickTime text must not trigger the decoder.
      const minf = await find(mdia, 'minf'), stbl = minf && await find(minf, 'stbl');
      const stsd = stbl && await find(stbl, 'stsd');
      if (stsd) for await (const entry of boxes(stsd.data + 8, stsd.end)) {
        if (['tx3g', 'stpp', 'wvtt', 'c608', 'c708'].includes(entry.type)) tracks.subtitleDecoder = true;
      }
    }
    if (kind !== 'soun' && kind !== 'vide') continue;
    playable.push(track);
    if (chaptersOnly) continue;
    const video = kind === 'vide';
    const minf = await find(mdia, 'minf'), stbl = minf && await find(minf, 'stbl'), stsd = stbl && await find(stbl, 'stsd');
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
        if (entry.data + 28 > entry.end) return;
        const headerBytes = await bytes(entry.data + 8, entry.data + 10);
        const sampleVersion = new DataView(headerBytes.buffer, headerBytes.byteOffset, headerBytes.byteLength).getUint16(0);
        const childStart = entry.data + (sampleVersion === 1 ? 44 : sampleVersion === 2 ? 64 : 28);
        if (childStart > entry.end) return;
        const children = { ...entry, data: childStart };
        let esds = await find(children, 'esds');
        if (!esds) {
          const wave = await find(children, 'wave');
          if (wave) esds = await find(wave, 'esds');
        }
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
  if (remaining <= 0 || (chaptersOnly ? !playable.length : !tracks.codecs.length)) return;
  const chpl = userData && await find(userData, 'chpl');
  // Both the chapter count and each UTF-8 title length fit in a single byte.
  if (chpl && chpl.end - chpl.data <= 9 + 255 * (9 + 255)) {
    tracks.chapters = mp4Chapters(await bytes(chpl.data, chpl.end));
  }
  if (!tracks.chapters && text.length) {
    const chapters = await quickTimeChapters({ bytes, boxes, find }, file.size, moov, playable, text).catch(() => undefined);
    if (remaining > 0) tracks.chapters = chapters;
  }
  return tracks;
}

/** Older catalogs may omit M4B chapters. Skip the audio payload by
 * following MP4 box extents and cache only the pages that contain metadata. */
export async function inspectBookChapters(address: string, signal: AbortSignal, fields?: RangeHeaders) {
  const url = new URL(address);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) return;
  const block = 64 * 1024;
  const pages = new Map<number, Uint8Array>();
  let version: MediaVersion | undefined;
  async function page(index: number) {
    signal.throwIfAborted();
    const cached = pages.get(index);
    if (cached) return cached;
    if (pages.size >= 64) throw new RangeError('Chapter metadata exceeds the read budget');
    const start = index * block, end = Math.min(start + block, version?.size ?? Infinity) - 1;
    const headers = new Headers({ Range: 'bytes=' + start + '-' + end });
    const validator = rangeValidator(version);
    if (validator) headers.set('If-Range', validator);
    const response = await fetchMediaResponse(fetch, url, { signal, headers, credentials: 'omit', redirect: 'error', referrerPolicy: 'no-referrer' });
    const data = await readMediaRange(response, start, end, version, undefined, signal, fields);
    version ??= { size: data.size, etag: data.etag, modified: data.modified };
    pages.set(index, data.bytes);
    return data.bytes;
  }
  const header = await page(0);
  if (!version || header.length < 8 || !['ftyp', 'wide', 'free', 'moov', 'mdat', 'skip'].includes(ascii.decode(header.subarray(4, 8)))) return;
  const { size } = version;
  const tracks = await mp4Tracks({ size, slice(start, end) {
    if (start < 0 || end < start || end > size || end - start > block * 16) throw new RangeError('Invalid chapter range');
    return { async arrayBuffer() {
      const result = new Uint8Array(end - start);
      for (let cursor = start; cursor < end;) {
        const chunk = await page(Math.floor(cursor / block));
        const offset = cursor % block, count = Math.min(chunk.length - offset, end - cursor);
        if (count < 1) throw new RangeError('Incomplete chapter data');
        result.set(chunk.subarray(offset, offset + count), cursor - start);
        cursor += count;
      }
      return result.buffer;
    } };
  } }, true);
  return tracks?.chapters;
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

export async function inspectLocalMedia(file: Blob): Promise<{
  contentType: string; hasAudio: boolean; audioTrackCount: number; subtitleDecoder?: true; chapters?: PlaybackChapter[];
} | undefined> {
  const head = new Uint8Array(await file.slice(0, 12).arrayBuffer());
  const webm = head.length >= 4 && new DataView(head.buffer).getUint32(0) === 0x1a45dfa3;
  const topBox = head.length >= 8 ? ascii.decode(head.subarray(4, 8)) : '';
  const isIsoOrQuickTime = topBox === 'ftyp' || topBox === 'moov' || topBox === 'wide' || topBox === 'free' || topBox === 'mdat' || topBox === 'skip';
  if (!webm && !isIsoOrQuickTime) {
    const audio = await inspectStandaloneAudio(file, head);
    if (audio) return { hasAudio: true, audioTrackCount: 1, ...audio };
    return;
  }
  const tracks = webm ? await webmTracks(file) : await mp4Tracks(file);
  if (tracks) return { hasAudio: tracks.audioTrackCount > 0, audioTrackCount: tracks.audioTrackCount,
    ...(tracks.chapters && { chapters: tracks.chapters }),
    ...('subtitleDecoder' in tracks && tracks.subtitleDecoder && { subtitleDecoder: tracks.subtitleDecoder }),
    contentType: (tracks.video ? 'video/' : 'audio/') + (webm ? 'webm' : 'mp4') + '; codecs="' + [...new Set(tracks.codecs)].join(',') + '"' };
  if (!webm) {
    const audio = await inspectStandaloneAudio(file, head);
    if (audio) return { hasAudio: true, audioTrackCount: 1, ...audio };
  }
}
