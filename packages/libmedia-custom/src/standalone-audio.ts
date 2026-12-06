import { inspectOggAudio } from './ogg-audio.ts';
import { id3Chapters, synchsafeSize } from './id3-chapters.ts';
import { flacChapters } from './vorbis-chapters.ts';
import type { PlaybackChapter } from './chapters.ts';

const mpeg1Bitrates = [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320];
const mpeg2Bitrates = [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160];
const sampleRates = [44100, 48000, 32000];
const ascii = new TextDecoder('ascii');
const waveSubtypeSuffix = [0, 0, 0, 0, 0x10, 0, 0x80, 0, 0, 0xaa, 0, 0x38, 0x9b, 0x71];
const waveChunkLimit = 128, extendedSize = 0xffffffff;

function waveBlockAlign(bytes: Uint8Array, size: number) {
  if (bytes.length < 16) return;
  const format = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let tag = format.getUint16(0, true);
  const channels = format.getUint16(2, true), rate = format.getUint32(4, true);
  const align = format.getUint16(12, true), bits = format.getUint16(14, true);
  if (tag === 0xfffe) {
    if (bytes.length < 40 || !waveSubtypeSuffix.every((byte, i) => byte === bytes[26 + i])) return;
    const extra = format.getUint16(16, true);
    if (extra < 22 || extra > size - 18 || format.getUint16(18, true) > bits) return;
    tag = format.getUint16(24, true);
  }
  const pcm = tag === 1 && [8, 16, 24, 32].includes(bits);
  const floating = tag === 3 && (bits === 32 || bits === 64);
  if ((pcm || floating) && channels && rate && align === channels * bits / 8 &&
      format.getUint32(8, true) === rate * align) return align;
}

async function wave64Lengths(file: Blob, declaredSize: number) {
  const bytes = new Uint8Array(await file.slice(12, 48).arrayBuffer());
  if (bytes.length !== 36 || ascii.decode(bytes.subarray(0, 4)) !== 'ds64') return;
  const view = new DataView(bytes.buffer);
  const size = view.getUint32(4, true), count = view.getUint32(32, true);
  if (size < 28 + count * 12) return;
  const end = 8 + (declaredSize === extendedSize ? Number(view.getBigUint64(8, true)) : declaredSize);
  const offset = 20 + size + size % 2;
  if (!Number.isSafeInteger(end) || offset > end || end > file.size) return;
  const chunks = new Map<string, number[]>();
  if (count) {
    // At most this many chunks can precede the audio in our metadata probe.
    const table = new Uint8Array(await file.slice(48, 48 + Math.min(count, waveChunkLimit) * 12).arrayBuffer());
    const lengths = new DataView(table.buffer);
    for (let at = 0; at < table.length; at += 12) {
      const name = ascii.decode(table.subarray(at, at + 4));
      const length = Number(lengths.getBigUint64(at + 4, true));
      const existing = chunks.get(name);
      if (existing) existing.push(length);
      else chunks.set(name, [length]);
    }
  }
  return { end, offset, dataSize: Number(view.getBigUint64(16, true)), chunks };
}

async function waveAudioType(file: Blob, header: Uint8Array, extended: boolean) {
  if (ascii.decode(header.subarray(8, 12)) !== 'WAVE') return;
  const declared = new DataView(header.buffer, header.byteOffset, header.byteLength).getUint32(4, true);
  const lengths = extended ? await wave64Lengths(file, declared) : undefined;
  if (extended && !lengths) return;
  const end = lengths?.end ?? 8 + declared;
  if (end > file.size) return;
  let offset = lengths?.offset ?? 12, align: number | undefined;
  // Read only chunk headers and the format. LIST metadata and sample payloads can be large.
  for (let count = 0; count < waveChunkLimit && offset + 8 <= end; count++) {
    const chunk = new Uint8Array(await file.slice(offset, offset + 8).arrayBuffer());
    const name = ascii.decode(chunk.subarray(0, 4));
    let size = new DataView(chunk.buffer).getUint32(4, true);
    if (lengths && size === extendedSize) {
      const full = name === 'data' ? lengths.dataSize : lengths.chunks.get(name)?.shift();
      if (full === undefined || !Number.isSafeInteger(full)) return;
      size = full;
    }
    offset += 8;
    if (size > end - offset) return;
    if (name === 'fmt ') {
      if (align) return;
      align = waveBlockAlign(new Uint8Array(await file.slice(offset, offset + Math.min(40, size)).arrayBuffer()), size);
      if (!align) return;
    } else if (name === 'data') {
      if (align && size >= align && size % align === 0) return 'audio/wav';
      return;
    }
    offset += size + (size % 2);
  }
}

function layer3FrameSize(header: Uint8Array) {
  if (header.length < 4 || header[0] !== 0xff || (header[1]! & 0xe6) !== 0xe2) return;
  const version = (header[1]! >> 3) & 3;
  if (version === 1) return;
  const bitrate = (version === 3 ? mpeg1Bitrates : mpeg2Bitrates)[header[2]! >> 4];
  const rate = sampleRates[(header[2]! >> 2) & 3];
  if (!bitrate || !rate) return;
  const hz = rate / (version === 3 ? 1 : version === 2 ? 2 : 4);
  return Math.floor((version === 3 ? 144000 : 72000) * bitrate / hz) + ((header[2]! >> 1) & 1);
}

function adtsFrame(header: Uint8Array) {
  if (header.length < 7 || header[0] !== 0xff || (header[1]! & 0xf6) !== 0xf0) return;
  const mpeg2 = (header[1]! & 8) !== 0;
  const profile = header[2]! >> 6, rateIndex = (header[2]! >> 2) & 15;
  if (rateIndex > 12 || (mpeg2 && profile === 3)) return;
  const channelConfig = ((header[2]! & 1) << 2) | (header[3]! >> 6);
  const size = ((header[3]! & 3) << 11) | (header[4]! << 3) | (header[5]! >> 5);
  const extraBlocks = header[6]! & 3;
  // Protected multi-block frames carry block offsets, a header CRC and a CRC per block.
  const protectionBytes = (header[1]! & 1) ? 0 : extraBlocks ? 4 * (extraBlocks + 1) : 2;
  if (size <= 7 + protectionBytes) return;
  return { size, mpeg2, profile, rateIndex, channelConfig };
}

/** Confirm the audio framing and collect optional chapters without reading the sample payload. */
export async function inspectStandaloneAudio(file: Blob, head: Uint8Array) {
  let header = head;
  const magic = ascii.decode(head.subarray(0, 4));
  if (magic === 'OggS') return inspectOggAudio(file);
  if (['RIFF', 'RF64', 'BW64'].includes(magic)) {
    const contentType = await waveAudioType(file, head, magic !== 'RIFF');
    return contentType ? { contentType } : undefined;
  }
  let start = 0;
  if (ascii.decode(header.subarray(0, 3)) === 'ID3') {
    const version = header[3]!, flags = header[5]!;
    if (header.length < 10 || version < 2 || version > 4 || header[4] === 0xff) return;
    const size = synchsafeSize(header.subarray(6, 10));
    if (size === undefined) return;
    start = 10 + size;
    if (version === 4 && (flags & 0x10)) start += 10;
    if (start + 4 > file.size) return;
    header = new Uint8Array(await file.slice(start, start + 8).arrayBuffer());
  }
  let contentType: string | undefined, chapters: PlaybackChapter[] | undefined;
  if (ascii.decode(header.subarray(0, 4)) === 'fLaC') {
    // FLAC starts with a 34-byte STREAMINFO block.
    if ((header[4]! & 0x7f) !== 0 || header[5] !== 0 || header[6] !== 0 || header[7] !== 34 || file.size <= start + 42) return;
    contentType = 'audio/flac';
    if (!(header[4]! & 0x80)) chapters = await flacChapters(file, start + 42).catch(() => undefined);
  } else contentType = await framedAudioType(file, start, header);
  if (!contentType) return;
  if (!chapters && start) chapters = await id3Chapters(file, head).catch(() => undefined);
  return { contentType, ...(chapters && { chapters }) };
}

async function framedAudioType(file: Blob, start: number, header: Uint8Array) {
  const adts = adtsFrame(header);
  if (adts) {
    const offset = start + adts.size;
    if (offset + 7 > file.size) return;
    const next = adtsFrame(new Uint8Array(await file.slice(offset, offset + 7).arrayBuffer()));
    if (next && offset + next.size <= file.size && adts.mpeg2 === next.mpeg2 && adts.profile === next.profile &&
        adts.rateIndex === next.rateIndex && adts.channelConfig === next.channelConfig) return 'audio/aac';
    return;
  }
  const first = layer3FrameSize(header);
  if (!first || start + first + 4 > file.size) return;
  const next = new Uint8Array(await file.slice(start + first, start + first + 4).arrayBuffer());
  const second = layer3FrameSize(next);
  if (second && start + first + second <= file.size && (header[1]! & 0x18) === (next[1]! & 0x18) &&
      (header[2]! & 0x0c) === (next[2]! & 0x0c)) return 'audio/mpeg';
}
