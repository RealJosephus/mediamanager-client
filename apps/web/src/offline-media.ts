import { DownloadStore } from '@mediamanager/app-state/offline-downloads';
import type { ClientMediaStore, SqlExecutor } from '@mediamanager/sqlite-engine';
import type { OfflineFiles } from './offline-files.ts';
export type { DownloadEntry, DownloadItem, DownloadKey, OpenedDownload } from '@mediamanager/app-state/offline-model';

export const downloadChannel = 'mediamanager.offline.control';

export class OfflineDownloads extends DownloadStore<File> {
  constructor(db: SqlExecutor, files: OfflineFiles, watch: Pick<ClientMediaStore, 'upsertWatchProgress' | 'getWatchProgress'>,
    locks: LockManager, channel: BroadcastChannel, preparePlayback?: (file: File, signal: AbortSignal) => Promise<void>) {
    super(db, {
      slots: () => files.slots(),
      verify: files.verify,
      remove: (slotId, fileId) => files.remove(slotId, fileId),
      write: (slotId, fileId, index, _offset, bytes) => files.write(slotId, fileId, index, bytes),
      async open({ slotId, title, extension }, fileId, count, size, type) {
        const parts = await files.parts(slotId, fileId, count, size);
        // The player can seek across disk-backed parts by slicing this File.
        return new File(parts, title + (extension ? '.' + extension : ''), { type });
      },
    }, watch, {
      createId: () => crypto.randomUUID(),
      async exclusive<T>(key: string, run: () => Promise<T>): Promise<T> { return await locks.request(key, run); },
      async held() { return new Set((await locks.query()).held?.map(lock => lock.name)); },
      changed: slotId => channel.postMessage({ type: 'change', slotId }),
      interruptOthers: (slotId, owner) => channel.postMessage({ type: 'interrupt', slotId, owner }),
      listen(abort) {
        channel.onmessage = ({ data }) => { if (data?.type === 'interrupt') abort(data.slotId, data.owner); };
      },
      close: () => channel.close(),
    }, preparePlayback);
  }
}
