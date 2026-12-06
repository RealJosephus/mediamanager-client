import { vorbisCommentChapters } from './vorbis-chapters.ts';

const ascii = new TextDecoder('ascii');

function page(bytes: Uint8Array, offset: number, fileSize: number, base = 0) {
  if (offset + 27 > bytes.length || ascii.decode(bytes.subarray(offset, offset + 4)) !== 'OggS' || bytes[offset + 4] !== 0) return;
  const header = new DataView(bytes.buffer, bytes.byteOffset + offset, 27);
  const data = offset + 27 + header.getUint8(26);
  if (data > bytes.length) return;
  const laces = bytes.subarray(offset + 27, data);
  const end = base + data + laces.reduce((sum, size) => sum + size, 0);
  if (!laces.length || end > fileSize) return;
  return { flags: header.getUint8(5), serial: header.getUint32(14, true), sequence: header.getUint32(18, true), laces, data: base + data, end };
}

function audioCodec(packet: Uint8Array) {
  if (packet.length === 30 && packet[0] === 1 && ascii.decode(packet.subarray(1, 7)) === 'vorbis') {
    const header = new DataView(packet.buffer, packet.byteOffset, packet.byteLength);
    const small = packet[28]! & 15, large = packet[28]! >> 4;
    if (header.getUint32(7, true) === 0 && packet[11] && header.getUint32(12, true) &&
      small >= 6 && small <= large && large <= 13 && (packet[29]! & 1)) return 'vorbis';
    return;
  }
  if (packet.length < 19 || ascii.decode(packet.subarray(0, 8)) !== 'OpusHead' || packet[8] !== 1) return;
  const channels = packet[9]!, family = packet[18];
  if (!channels) return;
  if (family === 0) return channels <= 2 && packet.length === 19 ? 'opus' : undefined;
  if ((family !== 255 && !(family === 1 && channels <= 8)) || packet.length !== 21 + channels) return;
  const streams = packet[19]!, coupled = packet[20]!, decoded = streams + coupled;
  if (streams && coupled <= streams && decoded <= 255 &&
      packet.subarray(21).every(channel => channel === 255 || channel < decoded)) return 'opus';
}

async function packetChapters(file: Blob, prefix: Uint8Array, first: NonNullable<ReturnType<typeof page>>, signatureSize: number) {
  const readPhysical = async (at: number, size: number) => at + size <= prefix.length
    ? prefix.subarray(at, at + size) : new Uint8Array(await file.slice(at, at + size).arrayBuffer());
  const spans: { offset: number; data: number; length: number }[] = [];
  let current = first, end = 0;
  for (;;) {
    const last = current.laces.findIndex(size => size < 255);
    const length = last < 0 ? current.laces.length * 255 : last * 255 + current.laces[last]!;
    spans.push({ offset: end, data: current.data, length });
    end += length;
    if (last >= 0) break;
    if (spans.length >= 512 || (current.flags & 4)) return;
    const at = current.end;
    const header = await readPhysical(at, Math.min(282, file.size - at));
    const next = page(header, 0, file.size, at);
    if (!next || (next.flags & ~4) !== 1 || next.serial !== first.serial || next.sequence !== current.sequence + 1) return;
    current = next;
  }
  // A logical comment field may cross page headers. Skip artwork and stop at the packet terminator.
  return vorbisCommentChapters(async (at, size) => {
    let result: Uint8Array | undefined;
    for (const span of spans) {
      if (span.offset >= at + size) break;
      const start = Math.max(at, span.offset), stop = Math.min(at + size, span.offset + span.length);
      if (start >= stop) continue;
      const bytes = await readPhysical(span.data + start - span.offset, stop - start);
      if (bytes.length !== stop - start) throw new RangeError('Incomplete Ogg page');
      if (bytes.length === size) return bytes;
      result ??= new Uint8Array(size);
      result.set(bytes, start - at);
    }
    return result ?? new Uint8Array();
  }, signatureSize, end);
}

export async function inspectOggAudio(file: Blob) {
  // The largest supported Opus ID is 276 bytes. Even a full second lacing table and
  // the comment signature fit in this prefix, independent of artwork and movie size.
  const bytes = new Uint8Array(await file.slice(0, 600).arrayBuffer());
  const id = page(bytes, 0, file.size);
  if (!id || id.flags !== 2 || id.sequence !== 0 || bytes.subarray(6, 14).some(byte => byte !== 0) ||
      id.laces.at(-1) === 255 || id.laces.subarray(0, -1).some(size => size !== 255)) return;
  const codec = audioCodec(bytes.subarray(id.data, id.end));
  if (!codec) return;
  // Grouped streams put all BOS pages first. Let the decoder enumerate those tracks.
  const comments = page(bytes, id.end, file.size);
  if (!comments || comments.flags !== 0 || comments.serial !== id.serial || comments.sequence !== 1 ||
      comments.end + 27 > file.size) return;
  const signature = codec === 'opus' ? 'OpusTags' : '\x03vorbis';
  if (comments.laces[0]! >= signature.length &&
      ascii.decode(bytes.subarray(comments.data, comments.data + signature.length)) === signature) {
    const contentType = 'audio/ogg; codecs="' + codec + '"';
    const chapters = await packetChapters(file, bytes, comments, signature.length).catch(() => undefined);
    return { contentType, ...(chapters && { chapters }) };
  }
}
