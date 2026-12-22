// Leave space for a JSON envelope when transporting base64 in a 30 MB request.
export const maxFileBytes = 22_000_000;
const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const validExtension = (value: unknown) => typeof value === 'string' && /^[a-z0-9]{1,12}$/.test(value);

export function validExtensions(value: unknown): value is readonly string[] {
  return Array.isArray(value) && value.length > 0 && value.length <= 32
    && new Set(value).size === value.length && Array.from(value).every(validExtension);
}

/** Strip directory and file names on the host. A suffix conveys a format hint,
 * never a path or a contract about the contents. */
export function filePayload(name: string, base64: string) {
  const suffix = /\.([a-z0-9]{1,12})$/i.exec(name)?.[1]?.toLowerCase();
  if (!suffix) throw new Error('extension');
  return suffix + ':' + base64;
}

/** Only explicit action invocations carry this value. Never persist it in settings. */
export function fileAttachment(value: unknown, extensions: readonly string[] | undefined) {
  if (typeof value !== 'string' || value.length > 13 + Math.ceil(maxFileBytes / 3) * 4 || !validExtensions(extensions)) return;
  const split = value.indexOf(':');
  if (split < 1 || split > 12) return;
  const extension = value.slice(0, split);
  if (!extensions.includes(extension)) return;
  const base64 = value.slice(split + 1);
  if (!base64 || base64.length % 4) return;
  const padding = base64.endsWith('==') ? 2 : base64.endsWith('=') ? 1 : 0;
  const bytes = base64.length / 4 * 3 - padding;
  if (bytes > maxFileBytes) return;
  const data = base64.slice(0, base64.length - padding);
  if (/[^A-Za-z0-9+/]/.test(data) || (alphabet.indexOf(data[data.length - 1]!) & ((1 << (padding * 2)) - 1))) return;
  return { extension, bytes, base64, source: value };
}
