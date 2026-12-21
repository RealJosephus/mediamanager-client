import { message as t } from '@mediamanager/i18n';
import { requireNativeModule } from 'expo';
import { randomUUID } from 'expo-crypto';
import { Directory, File, FileMode, Paths } from "expo-file-system";
import { mediaAddress, mediaLibrary, mediaName, mediaPrefix, sameCachedFile, type CachedVersion, type MediaKind } from "./media-files";

export type CacheProgress = { bytes: number; total: number };
type CacheTransfers = {
  addListener(name: 'onDownloadProgress', callback: (event: CacheProgress & { id: string }) => void): { remove(): void };
  download(id: string, url: string, photo: boolean): Promise<number>;
  cancel(id: string): Promise<void>;
};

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

export function listMedia(kind: MediaKind, collator?: Intl.Collator) {
  const dir = directory(kind);
  const entries = dir.list();
  cleanupOrphanDownloads(dir, entries, kind);
  return mediaLibrary(entries.map(entry => ({ uri: entry.uri, isDirectory: entry instanceof Directory })), kind, collator);
}

function findCachedFile(kind: MediaKind, uri: string) {
  // Only a completed child of this kind's device cache can be removed. Never
  // construct a File directly from a route, a server URL or a picker result.
  const entry = directory(kind).list().find(file => file.uri === uri);
  const name = mediaName(uri, kind);
  if (!name || !(entry instanceof File) || !entry.exists || activeDownloads.has(uri)) return;
  const modified = entry.modificationTime;
  if (modified == null) return;
  return { entry, version: { kind, uri, name, size: entry.size, modified } };
}

export function cacheVersion(kind: MediaKind, uri: string): CachedVersion | undefined {
  return findCachedFile(kind, uri)?.version;
}

export function removeCachedMedia(version: CachedVersion) {
  const current = findCachedFile(version.kind, version.uri);
  if (!current || !sameCachedFile(version, current.version)) return false;
  current.entry.delete();
  return true;
}

export async function cacheMedia(address: string, kind: MediaKind, signal: AbortSignal, progress: (value: CacheProgress) => void) {
  if (signal.aborted) return;
  const { url, name } = mediaAddress(address, kind);
  const dir = directory(kind);
  const target = new File(dir, name);
  if (target.exists) throw new CachedFileExists(target.uri);
  // Only completed downloads are visible. Concurrent moves cannot replace a cached file.
  const id = randomUUID().replaceAll('-', '').toLowerCase();
  const pending = new File(dir, ".download-" + id);
  const pendingUri = pending.uri;
  const transfers = requireNativeModule<CacheTransfers>('TVMediaCache');
  const subscription = transfers.addListener('onDownloadProgress', event => {
    if (event.id === id && !signal.aborted) progress({ bytes: event.bytes, total: event.total });
  });
  const cancel = () => { void transfers.cancel(id).catch(() => {}); };
  signal.addEventListener('abort', cancel, { once: true });
  activeDownloads.add(pendingUri);
  try {
    const size = await transfers.download(id, url, kind === 'photo');
    if (signal.aborted) return;
    if (size !== pending.size || !size) throw new Error('Incomplete transfer');
    const file = pending.open(FileMode.ReadOnly);
    try {
      if (!mediaPrefix(kind, file.readBytesSync(Math.min(size, 512)), size)) throw new Error('Invalid media');
    } finally { file.close(); }
    if (target.exists) throw new CachedFileExists(target.uri);
    pending.moveSync(target, { overwrite: false });
    return target.uri;
  } finally {
    signal.removeEventListener('abort', cancel);
    subscription.remove();
    activeDownloads.delete(pendingUri);
    // moveSync() updates the File instance to point at its destination.
    const partial = new File(pendingUri);
    try { if (partial.exists) partial.delete(); } catch { orphanCleaned.delete(kind); }
  }
}
