import type { PlaybackChapter } from './chapters.ts';

const utf8 = new TextDecoder('utf-8', { fatal: true });

/** Read Xiph chapter fields from the Vorbis comment block after STREAMINFO. */
export async function flacChapters(file: Blob, offset: number): Promise<PlaybackChapter[] | undefined> {
  for (let block = 0; block < 128 && offset + 4 <= file.size; block++) {
    const header = new DataView(await file.slice(offset, offset + 4).arrayBuffer()).getUint32(0);
    offset += 4;
    const end = offset + (header & 0xffffff);
    if (end > file.size) return;
    if ((header >>> 24 & 0x7f) === 4) {
      return vorbisCommentChapters(async (at, size) => new Uint8Array(await file.slice(at, at + size).arrayBuffer()), offset, end);
    }
    if (header >>> 31) return;
    offset = end;
  }
}

export async function vorbisCommentChapters(readAt: (offset: number, size: number) => Promise<Uint8Array>, start: number, end: number) {
  let at = start, budget = 256 * 1024;
  async function read(size: number) {
    if (at + size > end || size > budget) throw new RangeError('Invalid Vorbis comment size');
    const bytes = await readAt(at, size);
    if (bytes.length !== size) throw new RangeError('Incomplete Vorbis comment');
    at += size;
    budget -= size;
    return bytes;
  }
  async function length() {
    const bytes = await read(4);
    return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(0, true);
  }
  const vendor = await length();
  at += vendor;
  const count = await length();
  if (count > 4096 || count * 4 > end - at) return;
  const starts = new Map<string, number>(), names = new Map<string, string>();
  for (let i = 0; i < count; i++) {
    const size = await length();
    const field = at, next = at + size;
    if (next > end) return;
    // The longest supported field name is CHAPTER000NAME=. Skip unrelated values, including base64 covers.
    const prefix = await read(Math.min(size, 15));
    const equals = prefix.indexOf(61);
    if (equals !== -1) {
      const key = /^CHAPTER(\d{3})(NAME)?$/i.exec(String.fromCharCode(...prefix.subarray(0, equals)));
      if (key) {
        at = field + equals + 1;
        const value = utf8.decode(await read(next - at)).trim();
        if (key[2]) names.set(key[1]!, value);
        else {
          const time = /^(\d{1,9}):([0-5]\d):([0-5]\d(?:\.\d+)?)$/.exec(value);
          if (time) starts.set(key[1]!, Number(time[1]) * 3600 + Number(time[2]) * 60 + Number(time[3]));
        }
      }
    }
    at = next;
  }
  if (starts.size) return Array.from(starts, ([id, start]) => ({ start, title: names.get(id) ?? '' })).sort((a, b) => a.start - b.start);
}
