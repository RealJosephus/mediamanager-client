import type { createLibraryHub } from './library.ts';
import { DownloadStore, type DownloadCoordinator, type DownloadFiles } from './offline-downloads.ts';
import { saveEdition, type DownloadRequest } from './offline-editions.ts';
import type { DownloadKey, DownloadItem, OpenedDownload } from './offline-model.ts';
import { ClientMediaStore, type SqlExecutor } from '@mediamanager/sqlite-engine';

/** For devices with one SQLite connection and one process managing downloads. */
export class DeviceDownloadCoordinator implements DownloadCoordinator {
  private readonly pending = new Map<string, Promise<void>>();
  private readonly listeners = new Set<(slot: string) => void>();
  readonly createId: () => string;
  constructor(createId: () => string) { this.createId = createId; }

  async exclusive<T>(key: string, run: () => Promise<T>) {
    const operation = (this.pending.get(key) ?? Promise.resolve()).then(run);
    const settled = operation.then(() => undefined, () => undefined);
    this.pending.set(key, settled);
    try { return await operation; }
    finally {
      if (this.pending.get(key) === settled) this.pending.delete(key);
    }
  }
  async held() { return new Set(this.pending.keys()); }
  subscribe(listener: (slot: string) => void) {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }
  changed(slot: string) { for (const listener of this.listeners) listener(slot); }
}

export class DeviceMediaStore extends ClientMediaStore {
  readonly downloads: DownloadStore<string>;
  readonly changes: DeviceDownloadCoordinator;
  constructor(db: Pick<SqlExecutor, 'query' | 'run'>, files: DownloadFiles<string>, createId: () => string, now = Date.now) {
    super(db, now);
    this.changes = new DeviceDownloadCoordinator(createId);
    this.downloads = new DownloadStore(db, files, this, this.changes, undefined, now);
  }
  override deleteConnectionSlot(slotId: string) {
    return this.downloads.disconnect(slotId, () => super.deleteConnectionSlot(slotId));
  }
}

export function deviceDownloads(hub: ReturnType<typeof createLibraryHub>, store: DeviceMediaStore) {
  const { downloads } = store;
  function transfer(key: DownloadKey, current: () => boolean, intent: DownloadItem | string) {
    if (!current()) throw Error('forbidden');
    return downloads.start(key, request => {
      if (!current()) throw Error('forbidden');
      return hub.openDownload(key.slotId, key.itemId, key.versionId, request);
    }, intent);
  }
  let saved = Promise.resolve();
  return {
    subscribe: (listener: (slot: string) => void) => store.changes.subscribe(listener),
    list: (slot: string, verifyFiles = true) => hub.readOffline(slot, async current => {
      if (verifyFiles) await downloads.verify(slot, current);
      if (!current()) throw Error('forbidden');
      return downloads.list(slot);
    }),
    start: (item: DownloadRequest) => hub.readOffline(item.slotId, current => saveEdition(hub, item, current,
      () => downloads.list(item.slotId), file => transfer(file, current, file))),
    resume: (key: DownloadKey, expected: string) => hub.readOffline(key.slotId, current => transfer(key, current, expected)),
    pause: (key: DownloadKey, expected: string) => hub.readOffline(key.slotId, () => downloads.pause(key, expected)),
    remove: (key: DownloadKey, expected: string) => hub.readOffline(key.slotId, () => downloads.remove(key, expected)),
    open: (key: DownloadKey, expected?: string) => hub.readOffline(key.slotId, async current => {
      await saved;
      if (!current()) throw Error('forbidden');
      return { ...await downloads.open(key, expected), current };
    }),
    position(key: OpenedDownload, time: number, duration: number, ended: boolean, forward = false) {
      const next = hub.saveOfflinePosition(saved, key.slotId, () => downloads.savePosition(key, time, duration, ended), forward || ended);
      saved = next.catch(() => {});
      return next;
    },
  };
}
export type DeviceDownloads = ReturnType<typeof deviceDownloads>;
