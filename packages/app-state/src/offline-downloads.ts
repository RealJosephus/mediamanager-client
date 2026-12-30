import type { SourceDownloadRequest } from '@mediamanager/plugin-sdk';
import { sameDownloadPlan, type DownloadEntry, type DownloadItem, type DownloadKey, type DownloadFailure as Failure, type OfflineProgress, type OpenedDownload } from './offline-model.ts';
import type { ClientMediaStore, SqlExecutor } from '@mediamanager/sqlite-engine';
import { openDownloadBody, writeDownloadBody, type ByteCheckpoint } from '@mediamanager/host-core/offline-transfer';

interface Manifest extends ByteCheckpoint {
  item: DownloadItem;
  fileId: string;
  generation: string;
  chunks: number;
  contentType: string;
  phase: 'partial' | 'stored' | 'ready';
  owner: string | null;
  error?: Failure;
}
type OpenDownload = (request: SourceDownloadRequest) => Promise<Response>;
function downloadRevision(record: Manifest) {
  return record.fileId + ':' + record.generation + (record.phase === 'ready' ? ':ready' : ':transfer');
}
type WatchStore = Pick<ClientMediaStore, 'upsertWatchProgress' | 'getWatchProgress'>;

export interface DownloadFiles<Media> {
  slots(): Promise<string[]>;
  write(slotId: string, fileId: string, index: number, offset: number, bytes: Uint8Array<ArrayBuffer>): Promise<void>;
  open(item: DownloadItem, fileId: string, count: number, size: number, contentType: string): Promise<Media>;
  /** Single-file storage can trim an uncommitted append when claiming a paused transfer. */
  fileSize?(slotId: string, fileId: string, trimTo?: number): Promise<number | null>;
  verify?(slotId: string, fileId: string, count: number, size: number, current: () => boolean): Promise<void>;
  remove(slotId: string, fileId?: string): Promise<void>;
}

export interface DownloadCoordinator {
  createId(): string;
  exclusive<T>(key: string, run: () => Promise<T>): Promise<T>;
  held(): Promise<ReadonlySet<string | undefined>>;
  changed(slotId: string): void;
  interruptOthers?(slotId: string, owner?: string): void;
  listen?(abort: (slotId: string, owner?: string) => void): void;
  close?(): void;
}

function failure(reason: unknown): Failure {
  if (typeof DOMException !== 'undefined' && reason instanceof DOMException && reason.name === 'QuotaExceededError') return 'space';
  const code = reason instanceof Error ? reason.message : '';
  return code === 'forbidden' || code === 'response' || code === 'missing' || code === 'decoder' || code === 'space' ? code : 'request';
}

const ownerPrefix = 'mediamanager.offline.transfer:';
const keyColumns = 'slot_id = ? AND item_id = ? AND version_id = ?';
const keyValues = (key: DownloadKey) => [key.slotId, key.itemId, key.versionId];

export class DownloadStore<Media> {
  private readonly checks = new Set<Promise<void>>();
  private readonly db: Pick<SqlExecutor, 'query' | 'run'>;
  private readonly files: DownloadFiles<Media>;
  private readonly watch: WatchStore;
  private readonly coordinator: DownloadCoordinator;
  private readonly preparePlayback?: (file: Media, signal: AbortSignal) => Promise<void>;
  private readonly jobs = new Map<string, { slotId: string; controller: AbortController; done: Promise<void> }>();
  private closed = false;
  private readonly now: () => number;

  constructor(db: Pick<SqlExecutor, 'query' | 'run'>, files: DownloadFiles<Media>, watch: WatchStore, coordinator: DownloadCoordinator,
    preparePlayback?: (file: Media, signal: AbortSignal) => Promise<void>, now: () => number = Date.now) {
    this.db = db;
    this.files = files;
    this.watch = watch;
    this.now = now;
    this.coordinator = coordinator;
    this.preparePlayback = preparePlayback;
    coordinator.listen?.((slotId, owner) => this.abort(slotId, owner));
  }

  private async withSlot<T>(slotId: string, operation: () => Promise<T>): Promise<T> {
    return await this.coordinator.exclusive('mediamanager.offline.slot:' + slotId, operation);
  }

  private async requireSlot(slotId: string) {
    const [row] = await this.db.query(`SELECT 1 FROM connection_slot WHERE slot_id = ? AND enabled = 1
      AND playable = 1 AND is_api_key_admin = 0 AND user_id IS NOT NULL AND user_id <> ''`, [slotId]);
    if (!row) throw new Error('forbidden');
  }

  private async read(key: DownloadKey): Promise<Manifest | undefined> {
    const [row] = await this.db.query('SELECT manifest FROM offline_download WHERE ' + keyColumns, keyValues(key));
    if (row) return JSON.parse(String(row.manifest)) as Manifest;
  }

  private async save(record: Manifest) {
    await this.db.run(`INSERT INTO offline_download (slot_id, item_id, version_id, manifest) VALUES (?, ?, ?, ?)
      ON CONFLICT(slot_id, item_id, version_id) DO UPDATE SET manifest = excluded.manifest`,
      [...keyValues(record.item), JSON.stringify(record)]);
    this.coordinator.changed(record.item.slotId);
  }

  private markMissing(record: Manifest) {
    record.phase = 'partial';
    record.owner = null;
    record.bytes = record.chunks = 0;
    record.validator = null;
    record.modified = null;
    record.error = 'missing';
    return this.save(record);
  }

  async verify(slotId: string, allowed: () => boolean) {
    const check = this.verifyStored(slotId, () => !this.closed && allowed());
    this.checks.add(check);
    try { await check; }
    finally { this.checks.delete(check); }
  }

  private async verifyStored(slotId: string, current: () => boolean) {
    if (!current()) return;
    const records = await this.withSlot(slotId, async () => {
      await this.requireSlot(slotId);
      const rows = await this.db.query('SELECT manifest FROM offline_download WHERE slot_id = ?', [slotId]);
      const owners = await this.coordinator.held();
      return rows.map(({ manifest }) => JSON.parse(String(manifest)) as Manifest)
        .filter(row => row.bytes && !(row.owner && owners.has(ownerPrefix + row.owner)));
    });
    // A large title can have thousands of disk chunks. Don't keep an account
    // lock through those reads or let an old inspection invalidate a retry.
    for (const record of records) {
      if (!current()) return;
      try {
        if (record.phase === 'partial' && this.files.fileSize) {
          const size = await this.files.fileSize(slotId, record.fileId);
          if (size === null || size < record.bytes) throw Error('missing');
        } else if (this.files.verify) await this.files.verify(slotId, record.fileId, record.chunks, record.bytes, current);
        else await this.mediaFile(record);
      } catch (reason) {
        if (failure(reason) !== 'missing') throw reason;
        await this.withSlot(slotId, async () => {
          const saved = await this.read(record.item);
          if (!current() || !saved || !saved.bytes || saved.fileId !== record.fileId || saved.generation !== record.generation) return;
          await this.markMissing(saved);
        });
      }
    }
  }

  async list(slotId: string): Promise<DownloadEntry[]> {
    return this.withSlot(slotId, async () => {
      await this.requireSlot(slotId);
      const rows = await this.db.query('SELECT manifest FROM offline_download WHERE slot_id = ?', [slotId]);
      const owners = await this.coordinator.held();
      const entries: DownloadEntry[] = [];
      for (const { manifest } of rows) {
        const record = JSON.parse(String(manifest)) as Manifest;
        const running = !!record.owner && owners.has(ownerPrefix + record.owner);
        const { item, bytes, total, phase, error } = record;
        let state: DownloadEntry['state'] = error ? 'failed' : 'paused';
        if (phase === 'ready') state = 'ready';
        else if (running) state = phase === 'stored' ? 'preparing' : 'downloading';
        entries.push({ item, bytes, total, state, error, revision: downloadRevision(record) });
      }
      return entries;
    });
  }

  private abort(slotId: string, owner?: string) {
    for (const [id, job] of this.jobs) {
      if (job.slotId === slotId && (!owner || id === owner)) job.controller.abort();
    }
  }

  private interrupt(slotId: string, owner?: string) {
    this.abort(slotId, owner);
    this.coordinator.interruptOthers?.(slotId, owner);
  }

  start(key: DownloadKey, open: OpenDownload, intent: DownloadItem | string): Promise<void> {
    if (this.closed) return Promise.reject(new Error('request'));
    const owner = this.coordinator.createId();
    const controller = new AbortController();
    const done = this.coordinator.exclusive(ownerPrefix + owner, async () => {
      const record = await this.withSlot(key.slotId, async () => {
        controller.signal.throwIfAborted();
        await this.requireSlot(key.slotId);
        const saved = await this.read(key);
        // A save from an old detail view cannot restart a transfer that has
        // since been paused. Only an explicit retry can claim a saved row.
        let record: Manifest;
        if (typeof intent === 'string') {
          if (!saved || downloadRevision(saved) !== intent) throw Error('download-changed');
          if (saved.phase === 'ready' || (saved.owner && (await this.coordinator.held()).has(ownerPrefix + saved.owner))) return;
          record = saved;
        } else {
          if (key.slotId !== intent.slotId || key.itemId !== intent.itemId || key.versionId !== intent.versionId) throw Error('response');
          if (saved) {
            if (!sameDownloadPlan(saved.item, intent)) throw Error('parts');
            return;
          }
          const root = intent.part?.root ?? intent;
          const [conflict] = await this.db.query(`SELECT 1 FROM offline_edition
            WHERE slot_id = ? AND root_id = ? AND root_version = ? AND sequence IS NOT ? LIMIT 1`,
            [key.slotId, root.itemId, root.versionId, intent.part?.sequence ?? null]);
          if (conflict) throw Error('parts');
          record = { item: intent, fileId: this.coordinator.createId(), generation: owner, chunks: 0, bytes: 0,
            total: null, validator: null, contentType: '', phase: 'partial', owner: null };
        }
        if (record.phase === 'partial' && record.bytes && record.validator && this.files.fileSize) {
          // A crash between the append and the SQL commit can leave an extra tail.
          // Never mutate it during background verification or outside the claim lock.
          await this.files.fileSize(key.slotId, record.fileId, record.bytes);
          controller.signal.throwIfAborted();
        }
        record.generation = owner;
        record.owner = owner;
        delete record.error;
        await this.save(record);
        return record;
      });
      if (record) await this.transfer(record, owner, open, controller.signal);
    }).then(() => undefined).finally(() => this.jobs.delete(owner));
    this.jobs.set(owner, { slotId: key.slotId, controller, done });
    return done;
  }

  private async transfer(record: Manifest, owner: string, open: OpenDownload, signal: AbortSignal) {
    const { slotId } = record.item;
    // Only the owner of the current attempt may publish chunks. A late read from
    // another tab cannot resurrect a paused, replaced or signed-out transfer.
    const checkpoint = (change: () => Promise<void> | void) => this.withSlot(slotId, async () => {
      signal.throwIfAborted();
      if ((await this.read(record.item))?.owner !== owner) throw Object.assign(new Error('Transfer stopped'), { name: 'AbortError' });
      signal.throwIfAborted();
      await change();
      await this.save(record);
    });
    try {
      let saved: ByteCheckpoint = record, file: Media | undefined;
      if (record.bytes && (record.validator || record.phase === 'stored')) {
        try { file = await this.mediaFile(record); }
        catch (reason) {
          if (failure(reason) !== 'missing') throw reason;
          saved = { bytes: 0, total: null, validator: null };
        }
      }
      signal.throwIfAborted();
      if (record.phase !== 'stored' || !file) {
        await this.receive(record, saved, open, signal, checkpoint);
        file = undefined;
      }
      // Storage may have been reclaimed during the transfer, especially
      // on TV. Reopen the persisted bytes before making the file playable.
      const verified = file ?? await this.mediaFile(record);
      await this.preparePlayback?.(verified, signal);
      await checkpoint(() => { record.phase = 'ready'; record.owner = null; });
    } catch (reason) {
      await this.withSlot(slotId, async () => {
        // Read the last durable checkpoint. A disk or SQLite write may have failed.
        const saved = await this.read(record.item);
        if (saved?.owner !== owner) return;
        saved.owner = null;
        if (!signal.aborted) saved.error = failure(reason);
        await this.save(saved);
      });
    }
  }

  private async receive(record: Manifest, saved: ByteCheckpoint, open: OpenDownload, signal: AbortSignal,
    checkpoint: (write: () => void | Promise<void>) => Promise<void>) {
    // Every retry and server-capped interval belongs to the claimed copy.
    // A caller can carry an older view of the same offline key.
    const mediaSourceId = record.item.mediaSourceId ?? record.item.versionId;
    let response = await openDownloadBody(request => open({ ...request, mediaSourceId }), saved, signal);
    for (;;) {
      const current = response;
      try {
        // A 200 on resume can still end without delivering a single byte.
        // Keep the durable prefix and its validators until the first write.
        const cursor = { bytes: current.append ? record.bytes : 0, total: current.total, validator: current.validator };
        let first = true;
        const replacement = await writeDownloadBody(current, cursor, signal, async (data, modified) => {
          if (first) {
            // Commit the reset separately. A failed disk write must never
            // pair same-length replacement bytes with the old validator.
            await checkpoint(async () => {
              if (!current.append) {
                await this.files.remove(record.item.slotId, record.fileId);
                record.chunks = 0;
                record.bytes = 0;
                record.modified = null;
              }
              record.phase = 'partial';
              record.total = current.total;
              record.validator = current.validator;
              record.contentType = current.contentType;
            });
            first = false;
          }
          await checkpoint(async () => {
            await this.files.write(record.item.slotId, record.fileId, record.chunks, record.bytes, data);
            record.modified = modified;
            record.chunks++;
            record.bytes += data.byteLength;
          });
        });
        if (!replacement) break;
        response = replacement;
      } finally { void current.body.cancel().catch(() => undefined); }
    }
    // EOF was verified. Retrying an interrupted decoder install can now reuse the complete original.
    await checkpoint(() => { record.total = record.bytes; record.phase = 'stored'; });
  }

  private mediaFile(record: Manifest) {
    return this.files.open(record.item, record.fileId, record.chunks, record.bytes, record.contentType);
  }

  async pauseAccount(slotId: string) {
    // Include jobs that have not installed their first checkpoint yet.
    this.abort(slotId);
    await this.withSlot(slotId, async () => {
      const active = await this.db.query(
        `SELECT json_extract(manifest, '$.owner') AS owner FROM offline_download
          WHERE slot_id = ? AND json_type(manifest, '$.owner') = 'text'`, [slotId]);
      if (!active.length) return;
      // Interrupt only the current attempts in other tabs. A delayed message
      // must not cancel an authorized resume that acquired a new owner.
      for (const { owner } of active) this.interrupt(slotId, String(owner));
      await this.db.run(
        `UPDATE offline_download SET manifest = json_set(manifest, '$.owner', NULL)
          WHERE slot_id = ? AND json_type(manifest, '$.owner') = 'text'`, [slotId]);
      this.coordinator.changed(slotId);
    });
  }

  async pause(key: DownloadKey, expected: string) {
    await this.withSlot(key.slotId, async () => {
      await this.requireSlot(key.slotId);
      const record = await this.read(key);
      if (!record || downloadRevision(record) !== expected) throw Error('download-changed');
      if (!record.owner) return;
      this.interrupt(key.slotId, record.owner);
      record.owner = null;
      await this.save(record);
    });
  }

  async remove(key: DownloadKey, expected: string) {
    await this.withSlot(key.slotId, async () => {
      await this.requireSlot(key.slotId);
      const record = await this.read(key);
      if (!record) return;
      if (expected !== downloadRevision(record)) throw Error('download-changed');
      if (record.owner) this.interrupt(key.slotId, record.owner);
      await this.files.remove(key.slotId, record.fileId);
      await this.db.run('DELETE FROM offline_download WHERE ' + keyColumns, keyValues(key));
      this.coordinator.changed(key.slotId);
    });
  }

  async open(key: DownloadKey, expected?: string) {
    const record = await this.withSlot(key.slotId, async () => {
      await this.requireSlot(key.slotId);
      const record = await this.read(key);
      if (expected !== undefined && (!record || downloadRevision(record) !== expected)) throw Error('download-changed');
      if (record?.phase !== 'ready') throw new Error('missing');
      return record;
    });
    let file;
    try { file = await this.mediaFile(record); }
    catch (reason) {
      if (failure(reason) === 'missing') await this.withSlot(key.slotId, async () => {
        const current = await this.read(key);
        if (current?.fileId !== record.fileId || current.generation !== record.generation || current.phase !== 'ready') return;
        await this.markMissing(current);
      });
      throw reason;
    }
    return this.withSlot(key.slotId, async () => {
      const current = await this.read(key);
      if (current?.fileId !== record.fileId || current.generation !== record.generation || current.phase !== 'ready') {
        throw new Error('missing');
      }
      const item = record.item;
      const progress = await this.watch.getWatchProgress(key.slotId, key.itemId, item.mediaSourceId ?? item.versionId);
      const position = progress ? (progress.played && progress.positionSeconds >= progress.durationSeconds ? 0 : progress.positionSeconds) : item.position;
      return { item: { ...item, position, playbackRevision: downloadRevision(current) }, file };
    });
  }

  async savePosition(key: OpenedDownload, position: number, duration: number, ended: boolean): Promise<OfflineProgress | undefined> {
    return this.withSlot(key.slotId, async () => {
      const record = await this.read(key);
      if (record?.phase !== 'ready' || !Number.isFinite(position) || !Number.isFinite(duration)) return;
      if (key.playbackRevision !== downloadRevision(record)) throw Error('download-changed');
      const { itemId, type, providerIds, seriesId, seasonId } = record.item;
      const mediaSourceId = record.item.mediaSourceId ?? record.item.versionId, updatedAt = this.now();
      const revision = await this.watch.upsertWatchProgress({ slotId: key.slotId, itemId, mediaSourceId, updatedAt, seriesId, seasonId,
        positionSeconds: Math.max(0, ended ? duration : position), durationSeconds: Math.max(0, duration), played: ended, synced: false });
      if (revision !== null) return { itemId, mediaSourceId, type, providerIds, updatedAt, revision };
    });
  }

  async disconnect(slotId: string, removeAccount: () => Promise<void>) {
    await this.withSlot(slotId, async () => {
      this.interrupt(slotId);
      await removeAccount();
      // SQLite revokes access first. An interrupted or temporarily locked unlink is retried on open.
      await this.files.remove(slotId).catch(() => undefined);
      this.coordinator.changed(slotId);
    });
  }

  async cleanDisconnectedSlots() {
    for (const slotId of await this.files.slots()) {
      await this.withSlot(slotId, async () => {
        const [account] = await this.db.query('SELECT 1 FROM connection_slot WHERE slot_id = ?', [slotId]);
        if (!account) await this.files.remove(slotId);
      });
    }
  }

  async close() {
    this.closed = true;
    for (const job of this.jobs.values()) job.controller.abort();
    await Promise.allSettled([...this.checks, ...Array.from(this.jobs.values(), job => job.done)]);
    this.coordinator.close?.();
  }
}
