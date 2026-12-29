import { awaitMedia, boundedBody, discardMedia, fetchMediaResponse, readAttachmentResponse, singleMediaBody, unfilteredMedia, withMediaReadDeadline, type MediaVersion, type RangeHeaders } from '@mediamanager/host-core/media-range';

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

/** FreeType handles compressed web fonts directly. Charge the reconstructed
 * SFNT size as well as bounding the actual bytes handed to the renderer. */
export function webFontBudget(bytes: Uint8Array) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.length);
  const format = view.getUint32(0);
  if (format !== 0x774f4646 && format !== 0x774f4632) return;
  const woff2 = format === 0x774f4632;
  const header = woff2 ? 48 : 44;
  if (bytes.length <= header || view.getUint32(8) !== bytes.length || view.getUint16(14) !== 0)
    throw new RangeError('Invalid compressed font header');
  const tables = view.getUint16(12), size = view.getUint32(16);
  if (!tables || size < 12 + tables * 16 || (woff2
    ? !view.getUint32(20) || view.getUint32(20) > bytes.length - header - tables
    : bytes.length < header + tables * 20)) throw new RangeError('Invalid compressed font size');
  return Math.max(bytes.length, size);
}

type FontResource = { url: string; size: number; attachment?: false }
  | { url: string; attachment: true; size?: number; fileName?: string };
export type SubtitleFontList = () => Promise<readonly FontResource[]>;

// Keep provenance on the particular bytes returned by this read. A different
// playback or a transcode can include another subset with the same name.
const embeddedNames = new WeakMap<Uint8Array, string>();

function uniqueNames<T>(items: readonly T[], key: (item: T) => unknown) {
  const names = new Map<string, T | undefined>();
  for (const item of items) {
    const name = key(item);
    if (typeof name === 'string' && name) names.set(name, names.has(name) ? undefined : item);
  }
  return names;
}

function usableFont(bytes: Uint8Array) {
  try {
    const size = webFontBudget(bytes);
    return size === undefined ? readSubtitleFontFaces(bytes).length > 0 : size <= maxSubtitleFontBytes;
  } catch { return false; }
}

function sameFont(a: Uint8Array, b: Uint8Array) {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

/** Embedded faces retain their order and first claim on the byte budget.
 * A failed or delayed optional resource must not disable the subtitle track. */
export async function readFallbackSubtitleFonts(embedded: readonly Uint8Array[], list: SubtitleFontList,
  owner: AbortSignal, maxBytes = maxSubtitleFontBytes, originalFile = false, fields?: RangeHeaders) {
  owner.throwIfAborted();
  const fonts: Uint8Array[] = [];
  const add = (bytes: Uint8Array) => {
    if (!fonts.some(font => sameFont(font, bytes))) fonts.push(bytes);
  };
  let remaining = maxBytes;
  for (const bytes of embedded) {
    remaining -= bytes.length;
    add(bytes);
  }
  if (remaining <= 0) return fonts;
  const signal = AbortSignal.any([owner, AbortSignal.timeout(10000)]);
  const seen = new Set<string>();
  let requests = 0;
  try {
    const descriptors = await awaitMedia(list(), signal);
    const originals = descriptors.filter(entry => entry.attachment === true);
    const names = originalFile ? uniqueNames(originals, entry => entry.fileName) : undefined;
    for (const entry of [...originals, ...descriptors.filter(entry => !entry.attachment)]) {
      signal.throwIfAborted();
      if (remaining <= 0 || requests >= 64) break;
      const { url, size } = entry;
      if (!url || seen.has(url) || (size === undefined ? !entry.attachment
        : !Number.isSafeInteger(size) || size <= 0 || size > remaining)) continue;
      seen.add(url);
      if (entry.attachment && entry.fileName && names?.get(entry.fileName) === entry &&
        embedded.some(bytes => embeddedNames.get(bytes) === entry.fileName &&
          (size === undefined || size === bytes.length) && usableFont(bytes))) continue;
      try {
        requests++;
        const response = await fetchMediaResponse(fetch, url, {
          signal, credentials: 'omit', cache: 'no-store', redirect: 'error', referrerPolicy: 'no-referrer',
        });
        const headers = response.headers, length = headers.get('Content-Length');
        if (response.status !== 200 || response.redirected || headers.has('Content-Range') || !singleMediaBody(headers)
          || !unfilteredMedia(headers, fields)
          || length !== null && (!/^\d+$/.test(length) || !Number(length) || Number(length) > remaining
            || size !== undefined && Number(length) !== size)) {
          discardMedia(response);
          continue;
        }
        // A missing length is common for source attachments. Even failed,
        // truncated or duplicate bodies spend the same aggregate read budget.
        const expected = size ?? (length === null ? undefined : Number(length));
        const bytes = await boundedBody(response, expected ?? remaining, count => { remaining -= count; }, signal);
        if ((expected === undefined || bytes.length === expected) && usableFont(bytes)) add(bytes);
      } catch { signal.throwIfAborted(); }
    }
  } catch { owner.throwIfAborted(); }
  owner.throwIfAborted();
  return fonts;
}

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

type FontStreams = readonly { mediaType: string; metadata: Record<string, unknown> }[];
type ReadRange = (start: number, end: number, signal: AbortSignal) => Promise<Uint8Array>;
const maxRangeBytes = 8 * 1024 * 1024;

function fontRanges(streams: FontStreams, maxBytes: number, size = Number.MAX_SAFE_INTEGER) {
  const ranges = [];
  const names = uniqueNames(streams, stream => stream.mediaType === 'Attachment' && stream.metadata.title);
  let remaining = maxBytes;
  for (const stream of streams) {
    const { mediaType, metadata } = stream;
    if (mediaType !== 'Attachment' || metadata.attachmentOffset == null || metadata.attachmentLength == null) continue;
    const start = Number(metadata.attachmentOffset), length = Number(metadata.attachmentLength);
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(length) || start < 0 || length <= 0 ||
      length > size - start || length > remaining) continue;
    const title = metadata.title;
    const fileName = typeof title === 'string' && names.get(title) === stream ? title : undefined;
    ranges.push({ start, end: start + length - 1, fileName });
    remaining -= length;
  }
  return ranges;
}

export async function readSubtitleFonts(file: Blob, streams: FontStreams, signal: AbortSignal, maxBytes = maxSubtitleFontBytes) {
  const fonts: Uint8Array[] = [];
  for (const { start, end, fileName } of fontRanges(streams, maxBytes, file.size)) {
    signal.throwIfAborted();
    const bytes = new Uint8Array(await file.slice(start, end + 1).arrayBuffer());
    if (fileName) embeddedNames.set(bytes, fileName);
    fonts.push(bytes);
    signal.throwIfAborted();
  }
  return fonts;
}

function remoteRanges(url: string, fields?: RangeHeaders): ReadRange {
  let version: MediaVersion | undefined;
  return (start, end, owner) => withMediaReadDeadline(owner, async (signal, progress) => {
    const response = await fetchMediaResponse(fetch, url, { headers: { Range: `bytes=${start}-${end}` },
      credentials: 'omit', referrerPolicy: 'no-referrer', signal });
    const part = await readAttachmentResponse(response, start, end, signal, progress, version, fields);
    version ??= part.version;
    return part.bytes;
  });
}

export async function readRemoteSubtitleFonts(source: string | ReadRange, streams: FontStreams, signal: AbortSignal,
  maxBytes = maxSubtitleFontBytes, fields?: RangeHeaders): Promise<Uint8Array[]> {
  const read: ReadRange = typeof source === 'string' ? remoteRanges(source, fields) : source;
  const fonts: Uint8Array[] = [];
  const ranges = fontRanges(streams, maxBytes);
  for (let i = 0; i < ranges.length; i++) {
    const first = i, { start } = ranges[i]!;
    let { end } = ranges[i]!;
    // Nearby subsets are typically separated by just an EBML attachment header.
    // Preserve the attachment order and never pass those gaps to the renderer.
    while (i + 1 < ranges.length) {
      const next = ranges[i + 1]!;
      if (next.start <= end || next.start - end > 4096 || next.end - start >= maxRangeBytes) break;
      end = next.end;
      i++;
    }
    signal.throwIfAborted();
    try {
      // Delegated proxy tickets limit every raw read to 8 MiB. A full CJK
      // font can be larger than that even when the remaining fonts are tiny.
      let data: Uint8Array | undefined;
      for (let offset = start; offset <= end; offset += maxRangeBytes) {
        const last = Math.min(end, offset + maxRangeBytes - 1);
        const part = await read(offset, last, signal);
        signal.throwIfAborted();
        if (part.length !== last - offset + 1) throw Error('Incomplete font attachment');
        if (offset === start && last === end) data = part;
        else (data ??= new Uint8Array(end - start + 1)).set(part, offset - start);
      }
      for (let j = first; j <= i; j++) {
        const range = ranges[j]!;
        const bytes = data!.subarray(range.start - start, range.end - start + 1);
        if (range.fileName) embeddedNames.set(bytes, range.fileName);
        fonts.push(bytes);
      }
    } catch { signal.throwIfAborted(); }
  }
  return fonts;
}
