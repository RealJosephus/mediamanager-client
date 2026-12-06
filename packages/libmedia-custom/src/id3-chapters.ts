import type { PlaybackChapter } from './chapters.ts';

const ascii = new TextDecoder('ascii');
const maxBytes = 256 * 1024;
interface Region { file: Blob; start: number; end: number }
interface Frame extends Region { id: string; flags: number }

export function synchsafeSize(bytes: Uint8Array) {
  if (bytes.length === 4 && bytes.every(byte => byte < 128)) {
    return bytes.reduce((size, byte) => size * 128 + byte, 0);
  }
}

function undoUnsynchronisation(bytes: Uint8Array<ArrayBuffer>) {
  let written = 0;
  for (let i = 0; i < bytes.length; i++) {
    const byte = bytes[i]!;
    bytes[written++] = byte;
    if (byte === 0xff && bytes[i + 1] === 0) i++;
  }
  return new Blob([bytes.subarray(0, written)]);
}

function titleText(bytes: Uint8Array) {
  const text = bytes.subarray(1);
  let encoding: string;
  switch (bytes[0]) {
    case 0: {
      // The ID3 Latin-1 encoding maps each byte to its own code point.
      const end = text.indexOf(0);
      return Array.from(end < 0 ? text : text.subarray(0, end), byte => String.fromCharCode(byte)).join('').trim();
    }
    case 1:
      if (text[0] === 0xff && text[1] === 0xfe) encoding = 'utf-16le';
      else if (text[0] === 0xfe && text[1] === 0xff) encoding = 'utf-16be';
      else return '';
      break;
    case 2: encoding = 'utf-16be'; break;
    case 3: encoding = 'utf-8'; break;
    default: return '';
  }
  return new TextDecoder(encoding).decode(text).split('\0', 1)[0]!.trim();
}

/** Read CHAP times and embedded TIT2 names, skipping artwork by its frame size. */
export async function id3Chapters(file: Blob, header: Uint8Array): Promise<PlaybackChapter[] | undefined> {
  const version = header[3], flags = header[5]!;
  if (ascii.decode(header.subarray(0, 3)) !== 'ID3' || (version !== 3 && version !== 4)) return;
  const size = synchsafeSize(header.subarray(6, 10));
  if (!size || 10 + size > file.size || (!(flags & 0x40) && !header[10])) return;

  const input = file;
  let bytesLeft = maxBytes, framesLeft = 2048;
  async function read(source: Blob, start: number, length: number) {
    if (source === input) {
      if (length > bytesLeft) throw new RangeError('ID3 chapter metadata exceeds the read limit');
      bytesLeft -= length;
    }
    const bytes = new Uint8Array(await source.slice(start, start + length).arrayBuffer());
    if (bytes.length !== length) throw new RangeError('Truncated ID3 chapter metadata');
    return bytes;
  }
  function frameSize(bytes: Uint8Array) {
    return version === 4 ? synchsafeSize(bytes) : new DataView(bytes.buffer, bytes.byteOffset, 4).getUint32(0);
  }
  async function* frames({ file, start, end }: Region): AsyncGenerator<Frame> {
    while (start + 10 <= end) {
      if (framesLeft-- <= 0) throw new RangeError('Too many ID3 frames');
      const bytes = await read(file, start, 10);
      if (!bytes[0]) return; // Padding.
      const id = ascii.decode(bytes.subarray(0, 4));
      const size = frameSize(bytes.subarray(4, 8));
      start += 10;
      if (!/^[A-Z0-9]{4}$/.test(id) || !size || size > end - start) return;
      yield { file, start, end: start + size, id, flags: bytes[9]! };
      start += size;
    }
  }
  async function payload(frame: Frame, tagUnsync = false): Promise<Region | undefined> {
    const flags = frame.flags;
    // Compressed, encrypted and reserved frame formats cannot be read as plain metadata.
    if (flags & (version === 3 ? ~0x20 : ~0x43)) return;
    let { file, start, end } = frame;
    if (version === 4 && (tagUnsync || (flags & 0x02))) {
      if (file === input && end - start > bytesLeft) return;
      file = undoUnsynchronisation(await read(file, start, end - start));
      start = 0;
      end = file.size;
    }
    if (flags & (version === 3 ? 0x20 : 0x40)) start++; // Group identifier.
    if (version === 4 && (flags & 0x01)) start += 4; // Data length indicator.
    if (start < end) return { file, start, end };
  }
  async function chapter({ file, start, end }: Region) {
    // The element identifier is a terminated Latin-1 string, independent of the title.
    while (start + 16 < end) {
      const prefix = await read(file, start, Math.min(32, end - 16 - start));
      const zero = prefix.indexOf(0);
      if (zero < 0) { start += prefix.length; continue; }
      start += zero + 1;
      const times = new DataView((await read(file, start, 8)).buffer);
      const from = times.getUint32(0), to = times.getUint32(4);
      if (to <= from) return;
      let title = '';
      for await (const sub of frames({ file, start: start + 16, end })) {
        if (sub.id !== 'TIT2') continue;
        const text = await payload(sub);
        if (text) title = titleText(await read(text.file, text.start, text.end - text.start));
        break;
      }
      return { start: from / 1000, end: to / 1000, title };
    }
  }

  let start = 10, end = 10 + size;
  // v2.3 applies unsynchronisation to the whole tag before any frame can be located.
  if (version === 3 && (flags & 0x80)) {
    if (size > maxBytes) return;
    file = undoUnsynchronisation(await read(file, start, size));
    start = 0;
    end = file.size;
  }
  if (flags & 0x40) {
    if (end - start < 4) return;
    const extended = frameSize(await read(file, start, 4));
    if (extended === undefined || extended < 6) return;
    start += extended + (version === 3 ? 4 : 0);
  }
  const result: PlaybackChapter[] = [];
  for await (const frame of frames({ file, start, end })) {
    if (frame.id !== 'CHAP') continue;
    const body = await payload(frame, Boolean(flags & 0x80));
    const entry = body && await chapter(body);
    if (entry) result.push(entry);
  }
  if (result.length) return result.sort((a, b) => a.start - b.start);
}
