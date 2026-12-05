const decimal = (n: number) => String(n).padStart(2, '0');

/** ISO/IEC 14496-15 numbers HEVC compatibility flags from the most significant transmitted bit. */
export function hevcContentCodec(entry: string, c: Uint8Array) {
  if (c.length < 23 || c[0] !== 1) return;
  const profile = c[1]!, source = new DataView(c.buffer, c.byteOffset, c.byteLength).getUint32(2);
  let flags = 0;
  for (let bit = 0; bit < 32; bit++) flags = flags * 2 + ((source >>> bit) & 1);
  const space = ['', 'A', 'B', 'C'][profile >>> 6]!;
  const fields = [entry, space + (profile & 31), flags.toString(16).toUpperCase(),
    (profile & 32 ? 'H' : 'L') + c[12]!];
  let end = 12;
  while (end > 6 && c[end - 1] === 0) end--;
  for (const byte of c.subarray(6, end)) fields.push(byte.toString(16).toUpperCase().padStart(2, '0'));
  return fields.join('.');
}

export function vp9ContentCodec(c: Uint8Array) {
  if (c.length < 12 || c[0] !== 1 || c[1] || c[2] || c[3] || c[10] || c[11]) return;
  const profile = c[4]!, level = c[5]!, depth = c[6]! >>> 4, chroma = (c[6]! >>> 1) & 7;
  if (profile > 3 || ![8, 10, 12].includes(depth) || (profile < 2) !== (depth === 8) ||
      chroma > 3 || (profile % 2 === 0) !== (chroma <= 1) ||
      ![10, 11, 20, 21, 30, 31, 40, 41, 50, 51, 52, 60, 61, 62].includes(level)) return;
  const fields = [profile, level, depth, chroma, c[7]!, c[8]!, c[9]!, c[6]! & 1];
  if (fields.some(value => value > 99)) return;
  return 'vp09.' + fields.map(decimal).join('.');
}

export function av1ContentCodec(c: Uint8Array, nclx?: Uint8Array) {
  if (c.length < 4 || c[0] !== 0x81) return;
  const profile = c[1]! >>> 5, level = c[1]! & 31, format = c[2]!;
  const highDepth = Boolean(format & 64), twelveBit = Boolean(format & 32), mono = (format >>> 4) & 1;
  if (profile > 2 || (twelveBit && (profile !== 2 || !highDepth))) return;
  const base = `av01.${profile}.${decimal(level)}${format & 128 ? 'H' : 'M'}.${decimal(twelveBit ? 12 : highDepth ? 10 : 8)}`;
  if (!nclx) return base;
  if (nclx.length < 11) return;
  const view = new DataView(nclx.buffer, nclx.byteOffset, nclx.byteLength);
  const color = [view.getUint16(4), view.getUint16(6), view.getUint16(8)];
  if (color.some(value => value > 99)) return;
  const x = (format >>> 3) & 1, y = (format >>> 2) & 1;
  const position = x && y ? format & 3 : 0;
  const tail = [mono, `${x}${y}${position}`, ...color.map(decimal), nclx[10]! >>> 7].join('.');
  return tail === '0.110.01.01.01.0' ? base : base + '.' + tail;
}
