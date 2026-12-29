import type { createLibraryHub } from '@mediamanager/app-state/library';
import { DownloadStore, type DownloadCoordinator, type DownloadFiles } from '@mediamanager/app-state/offline-downloads';
import { saveEdition, type DownloadSelection } from '@mediamanager/app-state/offline-editions';
import type { DownloadKey, DownloadItem } from '@mediamanager/app-state/offline-model';
import { ClientMediaStore, type SqlExecutor } from '@mediamanager/sqlite-engine';

/** All TV surfaces share a single connection and transfer coordinator. */
export class TVDownloadCoordinator implements DownloadCoordinator {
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

export class TVMediaStore extends ClientMediaStore {
  readonly downloads: DownloadStore<string>;
  readonly changes: TVDownloadCoordinator;
  constructor(db: Pick<SqlExecutor, 'query' | 'run'>, files: DownloadFiles<string>, createId: () => string) {
    super(db);
    this.changes = new TVDownloadCoordinator(createId);
    this.downloads = new DownloadStore(db, files, this, this.changes);
  }
  override deleteConnectionSlot(slotId: string) {
    return this.downloads.disconnect(slotId, () => super.deleteConnectionSlot(slotId));
  }
}

export function tvDownloads(hub: ReturnType<typeof createLibraryHub>, store: TVMediaStore) {
  const { downloads } = store;
  function transfer(key: DownloadKey, current: () => boolean, item?: DownloadItem) {
    if (!current()) throw Error('forbidden');
    return downloads.start(key, request => {
      if (!current()) throw Error('forbidden');
      return hub.openDownload(key.slotId, key.itemId, key.versionId, request);
    }, item);
  }
  let saved = Promise.resolve();
  return {
    subscribe: (listener: (slot: string) => void) => store.changes.subscribe(listener),
    list: (slot: string) => hub.readOffline(slot, () => downloads.list(slot)),
    start: (item: DownloadSelection) => hub.readOffline(item.slotId, current => saveEdition(hub, item, current,
      () => downloads.list(item.slotId), file => transfer(file, current, file))),
    resume: (key: DownloadKey) => hub.readOffline(key.slotId, current => transfer(key, current)),
    pause: (key: DownloadKey) => hub.readOffline(key.slotId, () => downloads.pause(key)),
    remove: (key: DownloadKey, expected: string) => hub.readOffline(key.slotId, () => downloads.remove(key, expected)),
    open: (key: DownloadKey) => hub.readOffline(key.slotId, async current => {
      await saved;
      if (!current()) throw Error('forbidden');
      return { ...await downloads.open(key), current };
    }),
    position(key: DownloadKey, time: number, duration: number, ended: boolean) {
      const next = hub.withPlaybackTurn(saved, key.slotId, () => downloads.savePosition(key, time, duration, ended), 'downloads');
      saved = next.catch(() => {});
      return next;
    },
  };
}
export type TVDownloads = ReturnType<typeof tvDownloads>;
