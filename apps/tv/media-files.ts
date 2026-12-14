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

export function mediaAddress(address: string, kind: MediaKind): { url: string; name: string } {
  const parsed = streamAddress(address, true);
  if (!parsed) throw new Error(t('player:requireHttps'));
  const { url } = parsed;
  const name = mediaName(url.pathname, kind);
  if (!name) throw new Error(kind === "photo" ? t('player:choosePhoto') : t('player:chooseVideo'));
  return { url: url.href, name };
}

export type CachedMedia = Readonly<{ uri: string; name: string }>;
export function televisionStream(address: string): CachedMedia | undefined {
  const parsed = streamAddress(address, true);
  return parsed && { uri: parsed.url.href, name: parsed.title };
}

export interface NetworkSurface {
  openNetwork(url: string, title: string, position: number, paused: boolean, protectedContent: boolean,
    options: { referrer?: string; sourcePluginId?: string; localRecovery?: string }): Promise<void>;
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
