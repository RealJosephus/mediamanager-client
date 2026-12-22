/** The upload body is base64. Keep the binary file below its encoded transport limit. */
export const maxImageBytes = 22_500_000;
const maxPixels = 67_108_864;
const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

/** Inspect PNG IHDR or a JPEG start-of-frame before asking a platform decoder
 * to display the image. Only read header bytes, even for large EXIF segments. */
function dimensions(base64: string, size: number, png: boolean) {
  function byte(offset: number) {
    if (offset >= size) return -1;
    const i = Math.floor(offset / 3) * 4 + offset % 3, shift = 2 * (1 + offset % 3);
    return ((alphabet.indexOf(base64[i]!) << shift) | (alphabet.indexOf(base64[i + 1]!) >> (6 - shift))) & 255;
  }
  const short = (i: number) => byte(i) * 256 + byte(i + 1);
  const int = (i: number) => short(i) * 65536 + short(i + 2);
  if (png) {
    if (size >= 45 && int(0) === 0x89504e47 && int(4) === 0x0d0a1a0a && int(8) === 13 && int(12) === 0x49484452) {
      return { width: int(16), height: int(20) };
    }
    return;
  }
  if (short(0) !== 0xffd8) return;
  for (let i = 2; i < size && byte(i) === 255;) {
    while (byte(i) === 255) ++i;
    const marker = byte(i++);
    if (marker === 0xda || marker === 0xd9 || marker < 0) break;
    if (marker === 1 || (marker >= 0xd0 && marker <= 0xd7)) continue;
    const length = short(i);
    if (length < 2 || i + length > size) break;
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      if (length < 11) return;
      return { width: short(i + 5), height: short(i + 3) };
    }
    i += length;
  }
}

/** Accept raw base64 from the file picker. Derive the type from the bytes,
 * never the local file name, extension, or a MIME type supplied by a plugin. */
export function imageAttachment(base64: string) {
  if (base64.length < 24 || base64.length > maxImageBytes * 4 / 3 || base64.length % 4) return;
  const padding = base64.endsWith('==') ? 2 : base64.endsWith('=') ? 1 : 0;
  const data = base64.slice(0, base64.length - padding);
  if (/[^A-Za-z0-9+/]/.test(data) || (alphabet.indexOf(data[data.length - 1]!) & ((1 << (padding * 2)) - 1))) return;
  const png = base64.startsWith('iVBOR');
  const bytes = base64.length / 4 * 3 - padding;
  const shape = dimensions(base64, bytes, png);
  if (!shape || !shape.width || !shape.height || shape.width * shape.height > maxPixels) return;
  const mime = png ? 'image/png' : 'image/jpeg';
  return { ...shape, bytes, mime, source: 'data:' + mime + ';base64,' + base64 };
}

export function validImageAttachment(value: unknown): value is string {
  return typeof value === 'string' && value.length <= maxImageBytes * 4 / 3 + 23
    && /^data:image\/(?:jpeg|png);base64,/.test(value)
    && imageAttachment(value.slice(value.indexOf(',') + 1))?.source === value;
}

/** Never navigate to an arbitrary URI scheme supplied by an extension. */
export function validImagePreview(value: unknown): value is string {
  if (validImageAttachment(value)) return true;
  if (typeof value !== 'string' || value.length > 8192 || !/^https?:\/\//i.test(value)) return false;
  try {
    const url = new URL(value);
    return !url.password && !url.username && !!url.hostname;
  } catch { return false; }
}
