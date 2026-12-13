import { message as t } from '@mediamanager/i18n';
import { Directory, File, Paths } from "expo-file-system";
import { mediaAddress, mediaLibrary, type MediaKind } from "./media-files";

export class CachedFileExists extends Error {
  readonly uri: string;
  constructor(uri: string) { super(t('player:cacheDuplicate')); this.uri = uri; }
}

const activeDownloads = new Set<string>();
const orphanCleaned = new Set<MediaKind>();

function directory(kind: MediaKind) {
  const dir = new Directory(Paths.cache, kind === "photo" ? "mediamanager-photos" : "mediamanager-videos");
  dir.create({ idempotent: true, intermediates: true });
  return dir;
}

function cleanupOrphanDownloads(dir: Directory, entries: readonly (Directory | File)[], kind: MediaKind) {
  if (orphanCleaned.has(kind)) return;
  orphanCleaned.add(kind);
  for (const entry of entries) {
    if (entry instanceof Directory) continue;
    const base = entry.uri.slice(entry.uri.lastIndexOf("/") + 1);
    if (base.startsWith(".download-") && !activeDownloads.has(entry.uri)) {
      try { entry.delete(); } catch { /* Best-effort cleanup of interrupted downloads. */ }
    }
  }
}

export function listMedia(kind: MediaKind) {
  const dir = directory(kind);
  const entries = dir.list();
  cleanupOrphanDownloads(dir, entries, kind);
  return mediaLibrary(entries.map(entry => ({ uri: entry.uri, isDirectory: entry instanceof Directory })), kind);
}

export async function cacheMedia(address: string, kind: MediaKind, signal: AbortSignal) {
  const { url, name } = mediaAddress(address, kind);
  const dir = directory(kind);
  const target = new File(dir, name);
  if (target.exists) throw new CachedFileExists(target.uri);
  // Only completed downloads are visible. Concurrent moves cannot replace a cached file.
  const pending = new File(dir, ".download-" + Date.now() + "-" + Math.random().toString(36).slice(2));
  const pendingUri = pending.uri;
  activeDownloads.add(pendingUri);
  try {
    await File.downloadFileAsync(url, pending, { signal });
    if (signal.aborted) return;
    if (target.exists) throw new CachedFileExists(target.uri);
    await pending.move(target);
    return target.uri;
  } finally {
    activeDownloads.delete(pendingUri);
    // move() updates the File instance to point at its destination.
    const partial = new File(pendingUri);
    if (partial.exists) partial.delete();
  }
}
