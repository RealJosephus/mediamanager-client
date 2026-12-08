export interface SubtitleFontFace {
  names: string[];
  weight: string;
  style: 'normal' | 'italic' | 'oblique';
  bytes: Uint8Array<ArrayBuffer>;
}

interface Table {
  tag: number;
  offset: number;
  length: number;
}

const collection = 0x74746366, nameTag = 0x6e616d65, os2Tag = 0x4f532f32, headTag = 0x68656164;
const signatures = new Set([0x00010000, 0x4f54544f, 0x74727565, 0x74797031]);

function bounds(offset: number, length: number, size: number) {
  if (offset > size || length > size - offset) throw new RangeError('Font data exceeds its containing table');
}

function namesFrom(table: DataView): string[] {
  const count = table.getUint16(2), storage = table.getUint16(4);
  if (table.getUint16(0) > 1 || storage < 6 + 12 * count || storage > table.byteLength) {
    throw new RangeError('Invalid OpenType name table');
  }
  const names = new Set<string>();
  const unicode = new TextDecoder('utf-16be');
  for (let i = 0; i < count; i++) {
    const record = 6 + i * 12;
    const platform = table.getUint16(record), encoding = table.getUint16(record + 2);
    const id = table.getUint16(record + 6);
    if (id !== 1 && id !== 4 && id !== 6 && id !== 16 && id !== 21) continue;
    const length = table.getUint16(record + 8), offset = storage + table.getUint16(record + 10);
    bounds(offset, length, table.byteLength);
    let decoder: TextDecoder;
    if (platform === 0 || (platform === 3 && [0, 1, 10].includes(encoding))) {
      if (length % 2 !== 0) continue;
      decoder = unicode;
    } else if (platform === 1 && encoding === 0) {
      decoder = new TextDecoder('macintosh');
    } else continue;
    const text = decoder.decode(new Uint8Array(table.buffer, table.byteOffset + offset, length)).trim();
    if (text && !/[\u0000-\u001f\u007f]/u.test(text)) names.add(text);
  }
  return [...names];
}

function checksum(bytes: Uint8Array) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let sum = 0;
  for (let offset = 0; offset < bytes.length; offset += 4) sum = (sum + view.getUint32(offset)) >>> 0;
  return sum;
}

export const maxSubtitleFontBytes = 64 * 1024 * 1024;

function faceByteSize(tables: Table[]): number {
  const entries = tables.filter(table => table.tag !== 0x44534947);
  const directorySize = 12 + entries.length * 16;
  const padded = (length: number) => Math.ceil(length / 4) * 4;
  return directorySize + entries.reduce((sum, table) => sum + padded(table.length), 0);
}

function extractFace(source: Uint8Array, signature: number, tables: Table[]): Uint8Array<ArrayBuffer> {
  // Collection table offsets are file-relative. FontFace needs one independently loadable face.
  const entries = tables.filter(table => table.tag !== 0x44534947).sort((a, b) => a.tag - b.tag);
  const directorySize = 12 + entries.length * 16;
  const padded = (length: number) => Math.ceil(length / 4) * 4;
  const bytes = new Uint8Array(directorySize + entries.reduce((sum, table) => sum + padded(table.length), 0));
  const output = new DataView(bytes.buffer);
  const power = Math.floor(Math.log2(entries.length));
  output.setUint32(0, signature);
  output.setUint16(4, entries.length);
  output.setUint16(6, 16 * 2 ** power);
  output.setUint16(8, power);
  output.setUint16(10, entries.length * 16 - 16 * 2 ** power);
  let cursor = directorySize, adjustment = 0;
  for (const [i, table] of entries.entries()) {
    const dir = 12 + i * 16;
    bytes.set(source.subarray(table.offset, table.offset + table.length), cursor);
    if (table.tag === headTag && table.length >= 12) {
      adjustment = cursor + 8;
      output.setUint32(adjustment, 0);
    }
    output.setUint32(dir, table.tag);
    output.setUint32(dir + 4, checksum(bytes.subarray(cursor, cursor + padded(table.length))));
    output.setUint32(dir + 8, cursor);
    output.setUint32(dir + 12, table.length);
    cursor += padded(table.length);
  }
  if (adjustment) output.setUint32(adjustment, (0xb1b0afba - checksum(bytes)) >>> 0);
  return bytes;
}

export function readSubtitleFontFaces(source: Uint8Array, maxTotalBytes = maxSubtitleFontBytes): SubtitleFontFace[] {
  if (source.byteLength > maxTotalBytes) throw new RangeError('Subtitle font input exceeds maximum byte budget');
  const view = new DataView(source.buffer, source.byteOffset, source.byteLength);
  const isCollection = view.getUint32(0) === collection;
  const count = isCollection ? view.getUint32(8) : 1;
  if (isCollection) {
    const version = view.getUint32(4);
    if (!count || (version !== 0x10000 && version !== 0x20000)) throw new RangeError('Invalid OpenType collection header');
    bounds(12, count * 4 + (version === 0x20000 ? 12 : 0), view.byteLength);
  }
  const faces: SubtitleFontFace[] = [];
  const seen = new Set<number>();
  let extractedTotal = 0;
  for (let index = 0; index < count; index++) {
    const at = isCollection ? view.getUint32(12 + index * 4) : 0;
    if (seen.has(at)) continue;
    seen.add(at);
    const signature = view.getUint32(at);
    if (!signatures.has(signature)) throw new RangeError('Unknown OpenType face signature');
    const tableCount = view.getUint16(at + 4);
    bounds(at + 12, tableCount * 16, view.byteLength);
    const tables = new Map<number, Table>();
    for (let i = 0; i < tableCount; i++) {
      const record = at + 12 + i * 16;
      const tag = view.getUint32(record), offset = view.getUint32(record + 8), length = view.getUint32(record + 12);
      bounds(offset, length, view.byteLength);
      if (tables.has(tag)) throw new RangeError('Duplicate OpenType table');
      tables.set(tag, { tag, offset, length });
    }
    const name = tables.get(nameTag);
    if (!name) throw new RangeError('Missing OpenType name table');
    const names = namesFrom(new DataView(source.buffer, source.byteOffset + name.offset, name.length));
    const os2 = tables.get(os2Tag), head = tables.get(headTag);
    const macStyle = head && head.length >= 46 ? view.getUint16(head.offset + 44) : 0;
    const selection = os2 && os2.length >= 64 ? view.getUint16(os2.offset + 62) : 0;
    const weight = os2 && os2.length >= 6 ? view.getUint16(os2.offset + 4) : 0;
    const bold = selection & 0x20 || macStyle & 1;
    const oblique = os2 && os2.length >= 64 && view.getUint16(os2.offset) >= 4 && (selection & 0x200);
    const faceTables = [...tables.values()];
    const expectedSize = isCollection ? faceByteSize(faceTables) : source.byteLength;
    let bytes: Uint8Array<ArrayBuffer> | undefined;
    faces.push({
      names, weight: String(weight >= 1 && weight <= 1000 ? weight : bold ? 700 : 400),
      style: oblique ? 'oblique' : (selection & 1 || macStyle & 2) ? 'italic' : 'normal',
      get bytes() {
        if (!bytes) {
          if (extractedTotal + expectedSize > maxTotalBytes) {
            throw new RangeError('Extracted subtitle font faces exceed maximum memory budget');
          }
          bytes = isCollection ? extractFace(source, signature, faceTables) : Uint8Array.from(source);
          extractedTotal += bytes.byteLength;
        }
        return bytes;
      },
    });
  }
  return faces;
}

export async function readSubtitleFonts(
  file: Blob,
  streams: readonly { mediaType: string; metadata: Record<string, unknown> }[],
  signal: AbortSignal,
  maxBytes = maxSubtitleFontBytes,
): Promise<Uint8Array[]> {
  const fonts: Uint8Array[] = [];
  let totalBytes = 0;
  for (const { mediaType, metadata } of streams) {
    if (mediaType !== 'Attachment' || metadata.attachmentOffset == null || metadata.attachmentLength == null) continue;
    const offset = Number(metadata.attachmentOffset), length = Number(metadata.attachmentLength);
    if (!Number.isSafeInteger(offset) || !Number.isSafeInteger(length) || offset < 0 || length <= 0 || length > file.size - offset) continue;
    if (totalBytes + length > maxBytes) continue;
    signal.throwIfAborted();
    fonts.push(new Uint8Array(await file.slice(offset, offset + length).arrayBuffer()));
    totalBytes += length;
    signal.throwIfAborted();
  }
  return fonts;
}

/** H-38: Fetch deferred MKV ASS font attachments over HTTP Range requests for seekable remote containers. */
export async function readRemoteSubtitleFonts(
  url: string,
  streams: readonly { mediaType: string; metadata: Record<string, unknown> }[],
  signal: AbortSignal,
  maxBytes = maxSubtitleFontBytes,
): Promise<Uint8Array[]> {
  const fonts: Uint8Array[] = [];
  let totalBytes = 0;
  for (const { mediaType, metadata } of streams) {
    if (mediaType !== 'Attachment' || metadata.attachmentOffset == null || metadata.attachmentLength == null) continue;
    const offset = Number(metadata.attachmentOffset), length = Number(metadata.attachmentLength);
    if (!Number.isSafeInteger(offset) || !Number.isSafeInteger(length) || offset < 0 || length <= 0) continue;
    if (totalBytes + length > maxBytes) continue;
    signal.throwIfAborted();
    try {
      const response = await fetch(url, {
        headers: { Range: `bytes=${offset}-${offset + length - 1}` },
        credentials: 'omit',
        referrerPolicy: 'no-referrer',
        signal,
      });
      if (response.status !== 206) continue;
      const bytes = new Uint8Array(await response.arrayBuffer());
      signal.throwIfAborted();
      if (bytes.byteLength !== length) continue;
      fonts.push(bytes);
      totalBytes += bytes.byteLength;
    } catch (error) {
      if (signal.aborted) throw error;
    }
  }
  return fonts;
}
