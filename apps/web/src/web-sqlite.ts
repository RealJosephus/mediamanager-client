import { Factory, SQLITE_OPEN_CREATE, SQLITE_OPEN_READWRITE, SQLITE_ROW } from '@journeyapps/wa-sqlite';
import SQLiteModule from '@journeyapps/wa-sqlite/dist/wa-sqlite-async.mjs';
import wasmUrl from '@journeyapps/wa-sqlite/dist/wa-sqlite-async.wasm?url';
import { ClientMediaStore, initializeSchema, selectWebSqliteVfs, type SqlExecutor, type SqlRow, type SqlValue } from '@mediamanager/sqlite-engine';
import schema from '@mediamanager/sqlite-engine/schema.sql?raw';
import { IndexedDbLocks } from './indexeddb-locks';
import { downloadChannel, OfflineDownloads } from './offline-media';
import { opfsMediaFiles, supportsSyncFiles } from './offline-files';
import { prepareOfflinePlayback } from './offline-player-assets';

class WebMediaStore extends ClientMediaStore {
  readonly downloads?: OfflineDownloads;

  constructor(db: SqlExecutor, root?: FileSystemDirectoryHandle) {
    super(db);
    if (root && typeof BroadcastChannel === 'function') this.downloads = new OfflineDownloads(db, opfsMediaFiles(root),
      this, navigator.locks, new BroadcastChannel(downloadChannel), prepareOfflinePlayback);
  }

  override deleteConnectionSlot(slotId: string) {
    const remove = () => super.deleteConnectionSlot(slotId);
    return this.downloads ? this.downloads.disconnect(slotId, remove) : remove();
  }
}

type RegisteredVfs = Parameters<ReturnType<typeof Factory>['vfs_register']>[0];
type IndexedDbVfsFactory = {
  create(name: string, module: unknown, options: { lockPolicy: 'exclusive'; locks?: IndexedDbLocks }):
    Promise<RegisteredVfs & { close(): Promise<void> }>;
};

export async function openWebMediaStore(withDownloads = true) {
  let { vfs } = selectWebSqliteVfs({
    isSecureContext: self.isSecureContext,
    hasOpfsSyncAccessHandle: typeof navigator.storage?.getDirectory === 'function'
      && typeof globalThis.FileSystemFileHandle === 'function'
      && 'createSyncAccessHandle' in globalThis.FileSystemFileHandle.prototype,
    hasWebLocks: typeof navigator.locks?.request === 'function',
  });
  let opfsRoot: FileSystemDirectoryHandle | undefined;
  if (vfs === 'OPFSCoopSyncVFS') {
    // Resolve capability before opening SQLite. A database error must never silently switch stores.
    const root = await navigator.storage.getDirectory().catch(() => undefined);
    if (root && await supportsSyncFiles(root)) opfsRoot = root;
    else vfs = 'IDBBatchAtomicVFS';
  }
  const module = await SQLiteModule({ locateFile: () => wasmUrl });
  const sqlite = Factory(module);
  const fallbackLocks = typeof navigator.locks?.request === 'function' ? undefined : new IndexedDbLocks();
  const lockManager = fallbackLocks ?? navigator.locks;

  return lockManager.request(`mediamanager-sqlite:open:${vfs}`, {}, async () => {
    let closeVfs: (() => void | Promise<void>) | undefined;
    let releaseIdleHandles: (() => void) | undefined;
    let database: number | undefined;
    try {
      if (opfsRoot) {
        const { OPFSCoopSyncVFS } = await import('@journeyapps/wa-sqlite/src/examples/OPFSCoopSyncVFS.js');
        const root = opfsRoot;
        const opfs = await OPFSCoopSyncVFS.create('mediamanager-opfs', module, { getRoot: async () => root });
        sqlite.vfs_register(opfs);
        releaseIdleHandles = () => opfs.releaseIdleHandles();
      } else {
        const { IDBBatchAtomicVFS } = await import('@journeyapps/wa-sqlite/src/examples/IDBBatchAtomicVFS.js');
        // The published declaration describes the old constructor; the shipped VFS exposes an async factory.
        const idb = await (IDBBatchAtomicVFS as unknown as IndexedDbVfsFactory).create('mediamanager-idb', module,
          { lockPolicy: 'exclusive', locks: fallbackLocks });
        sqlite.vfs_register(idb);
        closeVfs = () => idb.close();
      }
      const db = database = await sqlite.open_v2('library.sqlite3', SQLITE_OPEN_CREATE | SQLITE_OPEN_READWRITE,
        vfs === 'OPFSCoopSyncVFS' ? 'mediamanager-opfs' : 'mediamanager-idb');

      let tail = Promise.resolve();
      let scheduled = 0;
      function enqueue<T>(operation: () => Promise<T>) {
        scheduled++;
        const request = tail.then(operation).finally(() => {
          // Hand the OPFS files back after the last statement is finalized.
          // A background page can stop servicing peer requests at any time.
          if (!--scheduled) releaseIdleHandles?.();
        });
        tail = request.then(() => undefined, () => undefined);
        return request;
      }

      async function execute(sql: string, values: readonly SqlValue[], rows?: SqlRow[]) {
        for await (const statement of sqlite.statements(db, sql)) {
          sqlite.bind_collection(statement, [...values]);
          const columns = rows ? sqlite.column_names(statement) : [];
          while (await sqlite.step(statement) === SQLITE_ROW) {
            if (!rows) continue;
            const row = sqlite.row(statement);
            rows.push(Object.fromEntries(columns.map((name, index) => {
              const value = row[index];
              if (value == null || typeof value === 'string' || typeof value === 'number') return [name, value ?? null];
              throw new TypeError('Unexpected SQLite column type.');
            })));
          }
        }
      }

      const executor = {
        exec: (sql: string) => enqueue(async () => { await sqlite.exec(db, sql); }),
        run: (sql: string, params: readonly SqlValue[] = []) => enqueue(() => execute(sql, params)),
        query: (sql: string, params: readonly SqlValue[] = []) => enqueue(async () => {
          const rows: SqlRow[] = [];
          await execute(sql, params, rows);
          return rows;
        }),
      };
      await executor.exec('PRAGMA temp_store = MEMORY; PRAGMA synchronous = FULL;');
      await initializeSchema(executor, schema);
      const store = new WebMediaStore(executor, withDownloads ? opfsRoot : undefined);
      await store.downloads?.cleanDisconnectedSlots().catch(() => undefined);
      return { store, vfs };
    } catch (error) {
      try { if (database !== undefined) await sqlite.close(database); }
      finally {
        await closeVfs?.();
        await fallbackLocks?.close();
      }
      throw error;
    }
  });
}
