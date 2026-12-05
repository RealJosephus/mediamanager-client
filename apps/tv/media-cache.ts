import { message as t } from '@mediamanager/i18n';
import { Directory, File, Paths } from "expo-file-system";
import { mediaAddress, mediaLibrary, type MediaKind } from "./media-files";

function directory(kind: MediaKind) {
  const dir = new Directory(Paths.cache, kind === "photo" ? "mediamanager-photos" : "mediamanager-videos");
  dir.create({ idempotent: true, intermediates: true });
  return dir;
}

export function listMedia(kind: MediaKind) {
  return mediaLibrary(directory(kind).listAsRecords(), kind);
}

export async function cacheMedia(address: string, kind: MediaKind, signal: AbortSignal) {
  const { url, name } = mediaAddress(address, kind);
  const dir = directory(kind);
  const target = new File(dir, name);
  if (target.exists) throw new Error(t('player:cacheDuplicate'));
  // Only completed downloads are visible. Concurrent moves cannot replace a cached file.
  const pending = new File(dir, ".download-" + Date.now() + "-" + Math.random().toString(36).slice(2));
  const pendingUri = pending.uri;
  try {
    await File.downloadFileAsync(url, pending, { signal });
    if (signal.aborted) return;
    await pending.move(target);
    return target.uri;
  } finally {
    // move() updates the File instance to point at its destination.
    const partial = new File(pendingUri);
    if (partial.exists) partial.delete();
  }
}
