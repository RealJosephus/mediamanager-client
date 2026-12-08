import type { PlaybackChapter } from './chapters.ts';
import { av1ContentCodec } from './mp4-video-codec.ts';

const utf8 = new TextDecoder();
const chaptersId = 0x1043a770, probeLimit = 64 * 1024;
const codecs = new Map([['V_VP8', 'vp8'], ['V_VP9', 'vp9'], ['V_AV1', 'av01'], ['A_OPUS', 'opus'], ['A_VORBIS', 'vorbis']]);
interface Bounds { start: number; end: number }
interface Element extends Bounds { id: number; offset: number; size: number; complete: boolean }

function* elements(data: Uint8Array, { start, end }: Bounds = { start: 0, end: data.length }): Generator<Element> {
  let at = start;
  function vint(id: boolean) {
    if (at >= end || !data[at]) return;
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
    const offset = at, id = vint(true), size = vint(false);
    if (id === undefined || size === undefined) return;
    yield { id, offset, start: at, end: Math.min(end, at + size), size, complete: size <= end - at };
    at += size;
  }
}

function uint(data: Uint8Array, field: Element) {
  if (!field.complete || field.size > 8) return;
  let value = 0;
  for (let i = field.start; i < field.end; i++) value = value * 256 + data[i]!;
  return value;
}

function readTracks(data: Uint8Array, group: Element) {
  const tracks = { codecs: [] as string[], audioTrackCount: 0, video: false };
  for (const entry of elements(data, group)) {
    if (entry.id !== 0xae || !entry.complete) continue;
    let type: number | undefined, codecId: string | undefined, codecPrivate: Uint8Array | undefined;
    for (const field of elements(data, entry)) {
      if (field.id === 0x83) type = uint(data, field);
      if (field.id === 0x86 && field.complete) codecId = utf8.decode(data.subarray(field.start, field.end));
      if (field.id === 0x63a2 && field.complete) codecPrivate = data.subarray(field.start, field.end);
    }
    if (type !== 1 && type !== 2) continue;
    let codec = codecId ? codecs.get(codecId) : undefined;
    if (codecId === 'V_AV1') {
      codec = codecPrivate ? av1ContentCodec(codecPrivate) : undefined;
    }
    if (!codec) return;
    if (type === 1) tracks.video = true; else tracks.audioTrackCount++;
    tracks.codecs.push(codec);
  }
  if (tracks.codecs.length) return tracks;
}

function chapter(data: Uint8Array, atom: Element): PlaybackChapter | undefined {
  let start: number | undefined, end: number | undefined, title = '', hidden = false;
  for (const field of elements(data, atom)) {
    if (!field.complete) return;
    if (field.id === 0x91) start = uint(data, field);
    if (field.id === 0x92) end = uint(data, field);
    if ((field.id === 0x98 && uint(data, field) === 1) || (field.id === 0x4598 && uint(data, field) === 0)) hidden = true;
    if (field.id === 0x80 && !title) {
      for (const text of elements(data, field)) {
        if (text.id === 0x85 && text.complete) title = utf8.decode(data.subarray(text.start, text.end)).replace(/\0+$/, '').trim();
      }
    }
  }
  if (start === undefined || (end !== undefined && end < start)) return;
  return { start: start / 1e9, end: end === undefined ? undefined : end / 1e9, title: hidden ? '' : title };
}

function readChapters(data: Uint8Array, group: Bounds) {
  let chosen: Element | undefined, ordered = false;
  for (const edition of elements(data, group)) {
    if (edition.id !== 0x45b9 || !edition.complete) continue;
    let hidden = false, preferred = false, isOrdered = false;
    for (const field of elements(data, edition)) {
      if (field.id === 0x45bd) hidden = uint(data, field) === 1;
      if (field.id === 0x45db) preferred = uint(data, field) === 1;
      if (field.id === 0x45dd) isOrdered = uint(data, field) === 1;
    }
    if (hidden || (chosen && !preferred)) continue;
    chosen = edition;
    ordered = isOrdered;
    if (preferred) break;
  }
  // An ordered edition has its own playback timeline, which the media element does not expose.
  if (!chosen || ordered) return;
  const chapters: PlaybackChapter[] = [];
  for (const atom of elements(data, chosen)) {
    if (atom.id !== 0xb6 || !atom.complete) continue;
    const item = chapter(data, atom);
    if (item) chapters.push(item);
  }
  if (chapters.length) return chapters.sort((a, b) => a.start - b.start);
}

function indexedChapterPosition(data: Uint8Array, seekHead: Element) {
  for (const seek of elements(data, seekHead)) {
    if (seek.id !== 0x4dbb || !seek.complete) continue;
    let id: number | undefined, position: number | undefined;
    for (const field of elements(data, seek)) {
      if (field.id === 0x53ab) id = uint(data, field);
      if (field.id === 0x53ac) position = uint(data, field);
    }
    if (id === chaptersId && position !== undefined && Number.isSafeInteger(position)) return position;
  }
}

async function chaptersAt(file: Blob, offset: number, segmentEnd: number) {
  if (!Number.isSafeInteger(offset) || offset + 5 > segmentEnd) return;
  const header = new Uint8Array(await file.slice(offset, Math.min(offset + 12, segmentEnd)).arrayBuffer());
  const group = elements(header).next().value;
  if (!group || group.id !== chaptersId || group.size > probeLimit) return;
  const start = offset + group.start, end = start + group.size;
  if (end > segmentEnd) return;
  const data = new Uint8Array(await file.slice(start, end).arrayBuffer());
  return readChapters(data, { start: 0, end: data.length });
}

export async function webmTracks(file: Blob) {
  const data = new Uint8Array(await file.slice(0, probeLimit).arrayBuffer());
  let webm = false;
  for (const root of elements(data)) {
    if (root.id === 0x1a45dfa3) {
      for (const e of elements(data, root)) {
        if (e.id === 0x4282 && e.complete) webm = utf8.decode(data.subarray(e.start, e.end)) === 'webm';
      }
    } else if (root.id === 0x18538067 && webm) {
      let tracks: ReturnType<typeof readTracks>, group: Element | undefined, indexedOffset: number | undefined;
      for (const child of elements(data, root)) {
        if (child.id === 0x1654ae6b && child.complete && !tracks) {
          tracks = readTracks(data, child);
          if (!tracks) return;
        }
        if (child.id === chaptersId) group = child;
        if (child.id === 0x114d9b74 && child.complete && indexedOffset === undefined) {
          const position = indexedChapterPosition(data, child);
          if (position !== undefined) indexedOffset = root.start + position;
        }
      }
      if (!tracks) return;
      let chapters: PlaybackChapter[] | undefined;
      const offset = group?.offset ?? indexedOffset;
      if (group?.complete) chapters = readChapters(data, group);
      else if (offset !== undefined) {
        chapters = await chaptersAt(file, offset, Math.min(file.size, root.start + root.size));
      }
      return { ...tracks, chapters };
    }
  }
}
