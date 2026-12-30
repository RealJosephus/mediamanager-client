import { message as t } from '@mediamanager/i18n';
import { streamAddress } from '@mediamanager/app-state/stream-address';
export type MediaKind = "photo" | "video";
const extensions = { photo: /\.(?:jpe?g|png)$/i, video: /\.(?:mkv|mp4|m4v|mov|webm|avi|m2?ts|mpg|mpeg)$/i };
const titleOrder = new Intl.Collator(undefined, { numeric: true });
const MAX_FILENAME_UTF8_BYTES = 200;

function utf8ByteLength(value: string): number {
  let bytes = 0;
  for (let index = 0; index < value.length; index++) {
    const code = value.charCodeAt(index);
    if (code < 0x80) bytes += 1;
    else if (code < 0x800) bytes += 2;
    else if (code >= 0xd800 && code <= 0xdbff && index + 1 < value.length) {
      bytes += 4;
      index += 1;
    } else bytes += 3;
  }
  return bytes;
}

export function mediaName(uri: string, kind: MediaKind): string | undefined {
  const segment = uri.slice(uri.lastIndexOf("/") + 1);
  let name: string;
  try { name = decodeURIComponent(segment); } catch { return undefined; }
  if (!extensions[kind].test(name) || name.startsWith(".") || /[\\/\u0000-\u001f\u007f]/u.test(name)) return undefined;
  if (utf8ByteLength(name) > MAX_FILENAME_UTF8_BYTES) return undefined;
  return name;
}

export class MediaAddressError extends Error {}

export function mediaAddress(address: string, kind: MediaKind): { url: string; name: string } {
  const parsed = streamAddress(address, true);
  if (!parsed) throw new MediaAddressError(t('player:requireHttps'));
  const { url } = parsed;
  const name = mediaName(url.pathname, kind);
  if (!name) throw new MediaAddressError(kind === "photo" ? t('player:choosePhoto') : t('player:chooseVideo'));
  return { url: url.href, name };
}

// Inspect only a bounded prefix. A CDN can respond with a login or error page
// at the signed media URL and still report a successful, full-length response.
export function mediaPrefix(kind: MediaKind, head: Uint8Array, size: number): boolean {
  if (!Number.isSafeInteger(size) || size < head.length || head.length < 12) return false;
  const view = new DataView(head.buffer, head.byteOffset, head.byteLength);
  const magic = view.getUint32(0);
  if (kind === "photo") {
    if (magic >>> 8 === 0xffd8ff) return head[3] !== 0 && head[3] !== 0xd9;
    return head.length >= 24 && size >= 45 && magic === 0x89504e47 && view.getUint32(4) === 0x0d0a1a0a
      && view.getUint32(8) === 13 && view.getUint32(12) === 0x49484452 && view.getUint32(16) > 0 && view.getUint32(20) > 0;
  }
  if (magic === 0x1a45dfa3) return head[4] !== 0; // Matroska or WebM
  if (magic === 0x52494646) return view.getUint32(8) === 0x41564920 && view.getUint32(4, true) + 8 <= size;
  if (magic === 0x000001ba || magic === 0x000001b3) return true; // MPEG pack or sequence
  // MPEG transport streams may carry a Blu-ray time prefix or FEC bytes.
  for (const period of [188, 192, 204, 208]) {
    const start = period === 192 ? 4 : 0;
    if (head[start] === 0x47 && head[start + period] === 0x47 && head[start + 2 * period] === 0x47) return true;
  }
  const type = String.fromCharCode(view.getUint8(4), view.getUint8(5), view.getUint8(6), view.getUint8(7));
  if (!['ftyp', 'wide', 'free', 'moov', 'mdat', 'skip', 'uuid'].includes(type)) return false;
  const length = magic === 1 && head.length >= 16 ? view.getUint32(8) * 2 ** 32 + view.getUint32(12) : magic || size;
  return length >= (magic === 1 ? 16 : 8) && length <= size && (type !== 'ftyp' || length < size);
}

export type CachedMedia = Readonly<{ uri: string; name: string }>;
export function televisionStream(address: string): CachedMedia | undefined {
  const parsed = streamAddress(address, true);
  return parsed && { uri: parsed.url.href, name: parsed.title };
}

export interface NetworkSurface {
  openNetwork(url: string, title: string, position: number, paused: boolean, protectedContent: boolean,
    options: { referrer?: string; sourcePluginId?: string; localRecovery?: string; expiresAtMs?: string; reauthorize?: string }): Promise<void>;
}

// Expo passes this options map as strings on both platforms. Keep the
// original absolute cutoff across fallback URLs and local decoder retries.
export function networkVideoOptions(stream?: { mediaReferrer?: string; sourcePluginId?: string; expiresAtMs?: number },
  localRecovery?: string, reauthorize = false) {
  return { referrer: stream?.mediaReferrer ?? '', sourcePluginId: stream?.sourcePluginId ?? '', localRecovery: localRecovery ?? '',
    ...stream?.expiresAtMs !== undefined && { expiresAtMs: String(stream.expiresAtMs), ...reauthorize && { reauthorize: 'true' } } };
}

type DecoderClock = { trackRevision?: number; time: number; duration: number; paused: boolean; ended: boolean };
export function expiredVideoClock<T extends DecoderClock>(previous: T, final: DecoderClock & { error?: string }) {
  if (final?.error !== 'expired' || !previous.trackRevision || previous.trackRevision !== final.trackRevision
    || !Number.isFinite(final.time) || final.time < 0 || !Number.isFinite(final.duration) || final.duration < 0
    || typeof final.paused !== 'boolean' || typeof final.ended !== 'boolean') return;
  return { ...previous, time: final.time, duration: final.duration || previous.duration, paused: final.paused, ended: final.ended };
}

/** The native source property is restricted to the TV cache. A pasted URL has
 * no source account, referrer, plugin identity, or playback reporting session. */
export function deviceVideoInput(item: CachedMedia) {
  if (item.uri.startsWith('file://')) return { file: item.uri };
  const stream = televisionStream(item.uri);
  return {
    async open(surface: NetworkSurface) {
      if (!stream) throw new Error(t('player:requireHttps'));
      await surface.openNetwork(stream.uri, stream.name, 0, false, false, {});
    },
  };
}
export type CachedVersion = CachedMedia & Readonly<{ size: number; modified: number; kind: MediaKind }>;

/** Revalidate the exact entry selected before showing a destructive confirmation. */
export function sameCachedFile(before: CachedVersion, after: CachedVersion) {
  return before.kind === after.kind && before.name === after.name && before.uri === after.uri &&
    mediaName(after.uri, after.kind) === after.name && before.size === after.size && Number.isSafeInteger(after.size) &&
    after.size >= 0 && before.modified === after.modified && Number.isFinite(after.modified);
}

export function adjacentMedia(items: readonly CachedMedia[], removed: string) {
  const index = items.findIndex(item => item.uri === removed);
  return index < 0 ? items[0]?.uri : items[index + 1]?.uri ?? items[index - 1]?.uri;
}

export function mediaLibrary(files: readonly { uri: string; isDirectory: boolean }[], kind: MediaKind, order = titleOrder): CachedMedia[] {
  const items: CachedMedia[] = [];
  for (const { uri, isDirectory } of files) {
    const name = mediaName(uri, kind);
    if (!isDirectory && name) items.push({ uri, name });
  }
  return items.sort((left, right) => order.compare(left.name, right.name) || left.uri.localeCompare(right.uri));
}
