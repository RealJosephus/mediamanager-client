export function ebmlVintSize(value: number): Uint8Array {
  if (value < 0x7f) return Uint8Array.of(0x80 | value);
  if (value < 0x3fff) return Uint8Array.of(0x40 | (value >> 8), value & 0xff);
  return Uint8Array.of(0x20 | (value >> 16), (value >> 8) & 0xff, value & 0xff);
}

export function ebmlUint(value: number): Uint8Array {
  if (value === 0) return Uint8Array.of(0);
  const bytes: number[] = [];
  let remaining = value;
  while (remaining > 0) { bytes.unshift(remaining & 0xff); remaining = Math.floor(remaining / 256); }
  return Uint8Array.from(bytes);
}

export function ebmlElement(idBytes: readonly number[], payload: Uint8Array): Uint8Array {
  const size = ebmlVintSize(payload.length);
  const out = new Uint8Array(idBytes.length + size.length + payload.length);
  out.set(idBytes, 0);
  out.set(size, idBytes.length);
  out.set(payload, idBytes.length + size.length);
  return out;
}

export function concat(...arrays: readonly Uint8Array[]): Uint8Array {
  const total = arrays.reduce((sum, a) => sum + a.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const a of arrays) { out.set(a, offset); offset += a.length; }
  return out;
}

export const compactFrame = Uint8Array.of(0xe7, 0x81, 0, 0xa3, 0x85, 0x81, 0, 0, 0x80, 55);
export const compactWindow = Uint8Array.of(0x1f, 0x43, 0xb6, 0x75, 0xff, ...compactFrame);
export function indexedMovie(payload = concat(compactFrame, ebmlElement([0xec], new Uint8Array(120000).fill(42))),
  ...following: Uint8Array[]) {
  const tracks = ebmlElement([0x16, 0x54, 0xae, 0x6b], concat(...[1, 2, 2].map((type, i) =>
    ebmlElement([0xae], concat(ebmlElement([0xd7], ebmlUint(i + 1)), ebmlElement([0x83], ebmlUint(type)))))));
  const cues = (offset: number) => ebmlElement([0x1c, 0x53, 0xbb, 0x6b], ebmlElement([0xbb], concat(
    ebmlElement([0xb3], ebmlUint(0)), ebmlElement([0xb7], concat(ebmlElement([0xf7], ebmlUint(1)), ebmlElement([0xf1], Uint8Array.of(offset)))))));
  const cluster = ebmlElement([0x1f, 0x43, 0xb6, 0x75], payload);
  return concat(ebmlElement([0x1a, 0x45, 0xdf, 0xa3], new Uint8Array()), ebmlElement([0x18, 0x53, 0x80, 0x67],
    concat(tracks, cues(tracks.length + cues(0).length), cluster, ...following)));
}
