const mpeg1Bitrates = [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320];
const mpeg2Bitrates = [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160];
const sampleRates = [44100, 48000, 32000];
const ascii = new TextDecoder('ascii');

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

/** Skip ID3 artwork and confirm the audio framing without reading the full track. */
export async function standaloneAudioType(file: Blob, header: Uint8Array) {
  let start = 0;
  if (ascii.decode(header.subarray(0, 3)) === 'ID3') {
    const version = header[3]!, flags = header[5]!;
    if (header.length < 10 || version < 2 || version > 4 || header[4] === 0xff) return;
    const size = header.subarray(6, 10);
    if (size.some(byte => byte >= 128)) return;
    start = 10 + size.reduce((length, byte) => length * 128 + byte, 0);
    if (version === 4 && (flags & 0x10)) start += 10;
    if (start + 4 > file.size) return;
    header = new Uint8Array(await file.slice(start, start + 8).arrayBuffer());
  }
  if (ascii.decode(header.subarray(0, 4)) === 'fLaC') {
    // FLAC starts with a 34-byte STREAMINFO block.
    if ((header[4]! & 0x7f) === 0 && header[5] === 0 && header[6] === 0 && header[7] === 34 &&
        file.size > start + 42) return 'audio/flac';
    return;
  }
  const first = layer3FrameSize(header);
  if (!first || start + first + 4 > file.size) return;
  const next = new Uint8Array(await file.slice(start + first, start + first + 4).arrayBuffer());
  const second = layer3FrameSize(next);
  if (second && start + first + second <= file.size && (header[1]! & 0x18) === (next[1]! & 0x18) &&
      (header[2]! & 0x0c) === (next[2]! & 0x0c)) return 'audio/mpeg';
}
