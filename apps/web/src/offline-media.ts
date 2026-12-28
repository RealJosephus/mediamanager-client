import type { SourceDownloadRequest, SourceVideoDetail } from '@mediamanager/plugin-sdk';
import type { ClientMediaStore, SqlExecutor } from '@mediamanager/sqlite-engine';
import type { OfflineFiles } from './offline-files.ts';
import { openDownloadBody, writeDownloadBody, type ByteCheckpoint } from '@mediamanager/libmedia-custom/offline-transfer';

export interface DownloadKey { slotId: string; itemId: string; versionId: string }
export interface DownloadItem extends DownloadKey {
  /** Watch history uses the playback source, which can differ from the offline file key. */
  mediaSourceId?: string;
  title: string;
  edition: string;
  extension?: string;
  type: SourceVideoDetail['type'];
  duration: number;
  position: number;
  spoilerHidden?: boolean;
  playbackSettings?: SourceVideoDetail['playbackSettings'];
  chapters: SourceVideoDetail['chapters'];
  segments?: SourceVideoDetail['segments'];
}
type Failure = 'forbidden' | 'space' | 'missing' | 'decoder' | 'response' | 'request';
export interface DownloadEntry {
  item: DownloadItem;
  removalRevision: string;
  bytes: number;
  total: number | null;
  state: 'downloading' | 'preparing' | 'paused' | 'ready' | 'failed';
  error?: Failure;
}
interface Manifest extends ByteCheckpoint {
  item: DownloadItem;
  fileId: string;
  chunks: number;
  contentType: string;
  phase: 'partial' | 'stored' | 'ready';
  owner: string | null;
  error?: Failure;
}
type OpenDownload = (request: SourceDownloadRequest) => Promise<Response>;
function removalRevision(record: Manifest) {
  return record.fileId + (record.phase === 'ready' ? ':ready' : ':transfer');
}
type WatchStore = Pick<ClientMediaStore, 'upsertWatchProgress' | 'getWatchProgress'>;

function failure(reason: unknown): Failure {
  if (reason instanceof DOMException && reason.name === 'QuotaExceededError') return 'space';
  const code = reason instanceof Error ? reason.message : '';
  return code === 'forbidden' || code === 'response' || code === 'missing' || code === 'decoder' || code === 'space' ? code : 'request';
}

const ownerPrefix = 'mediamanager.offline.transfer:';
export const downloadChannel = 'mediamanager.offline.control';
const keyColumns = 'slot_id = ? AND item_id = ? AND version_id = ?';
const keyValues = (key: DownloadKey) => [key.slotId, key.itemId, key.versionId];

export class OfflineDownloads {
  private readonly db: SqlExecutor;
  private readonly files: OfflineFiles;
  private readonly watch: WatchStore;
  private readonly locks: LockManager;
  private readonly channel: BroadcastChannel;
  private readonly preparePlayback?: (file: File, signal: AbortSignal) => Promise<void>;
  private readonly jobs = new Map<string, { slotId: string; controller: AbortController; done: Promise<void> }>();
  private closed = false;

  constructor(db: SqlExecutor, files: OfflineFiles, watch: WatchStore, locks: LockManager, channel: BroadcastChannel,
    preparePlayback?: (file: File, signal: AbortSignal) => Promise<void>) {
    this.db = db;
    this.files = files;
    this.watch = watch;
    this.locks = locks;
    this.channel = channel;
    this.preparePlayback = preparePlayback;
    channel.onmessage = ({ data }) => {
      if (data?.type === 'interrupt') this.abort(data.slotId, data.owner);
    };
  }

  private async withSlot<T>(slotId: string, operation: () => Promise<T>): Promise<T> {
    return await this.locks.request('mediamanager.offline.slot:' + slotId, operation);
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
    this.channel.postMessage({ type: 'change', slotId: record.item.slotId });
  }

  private async liveOwners() {
    const { held } = await this.locks.query();
    return new Set(held?.map(lock => lock.name));
  }

  async list(slotId: string): Promise<DownloadEntry[]> {
    return this.withSlot(slotId, async () => {
      await this.requireSlot(slotId);
      const rows = await this.db.query('SELECT manifest FROM offline_download WHERE slot_id = ?', [slotId]);
      const owners = await this.liveOwners();
      return rows.map<DownloadEntry>(({ manifest }) => {
        const record = JSON.parse(String(manifest)) as Manifest;
        const { item, bytes, total, owner, phase, error } = record;
        const running = !!owner && owners.has(ownerPrefix + owner);
        let state: DownloadEntry['state'] = error ? 'failed' : 'paused';
        if (phase === 'ready') state = 'ready';
        else if (running) state = phase === 'stored' ? 'preparing' : 'downloading';
        return { item, bytes, total, state, error, removalRevision: removalRevision(record) };
      });
    });
  }

  private abort(slotId: string, owner?: string) {
    for (const [id, job] of this.jobs) {
      if (job.slotId === slotId && (!owner || id === owner)) job.controller.abort();
    }
  }

  private interrupt(slotId: string, owner?: string) {
    this.abort(slotId, owner);
    this.channel.postMessage({ type: 'interrupt', slotId, owner });
  }

  start(key: DownloadKey, open: OpenDownload, item?: DownloadItem): Promise<void> {
    if (this.closed) return Promise.reject(new Error('request'));
    const owner = crypto.randomUUID();
    const controller = new AbortController();
    const done = this.locks.request(ownerPrefix + owner, async () => {
      const record = await this.withSlot(key.slotId, async () => {
        controller.signal.throwIfAborted();
        await this.requireSlot(key.slotId);
        const saved = await this.read(key);
        if (saved?.phase === 'ready' || (saved?.owner && (await this.liveOwners()).has(ownerPrefix + saved.owner))) return;
        if (!saved && !item) throw new Error('missing');
        const record: Manifest = saved ?? { item: item!, fileId: crypto.randomUUID(), chunks: 0, bytes: 0,
          total: null, validator: null, contentType: '', phase: 'partial', owner: null };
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
      if ((await this.read(record.item))?.owner !== owner) throw new DOMException('Transfer stopped', 'AbortError');
      signal.throwIfAborted();
      await change();
      await this.save(record);
    });
    try {
      let saved: ByteCheckpoint = record, file: File | undefined;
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
      if (this.preparePlayback) await this.preparePlayback(file ?? await this.mediaFile(record), signal);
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
    let response = await openDownloadBody(open, saved, signal);
    for (;;) {
      const current = response;
      try {
        await checkpoint(async () => {
          if (!current.append) {
            await this.files.remove(record.item.slotId, record.fileId);
            record.chunks = 0;
            record.bytes = 0;
          }
          record.phase = 'partial';
          record.total = current.total;
          record.validator = current.validator;
          record.contentType = current.contentType;
        });
        const replacement = await writeDownloadBody(current, record, signal, data => checkpoint(async () => {
          await this.files.write(record.item.slotId, record.fileId, record.chunks, data);
          record.chunks++;
          record.bytes += data.byteLength;
        }));
        if (!replacement) break;
        response = replacement;
      } finally { void current.body.cancel().catch(() => undefined); }
    }
    // EOF was verified. Retrying an interrupted decoder install can now reuse the complete original.
    await checkpoint(() => { record.total = record.bytes; record.phase = 'stored'; });
  }

  private async mediaFile(record: Manifest) {
    const { slotId, title, extension } = record.item;
    const parts = await this.files.parts(slotId, record.fileId, record.chunks, record.bytes);
    // File parts remain disk-backed. The normal player can seek and probe by slicing this File.
    return new File(parts, title + (extension ? '.' + extension : ''), { type: record.contentType });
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
      this.channel.postMessage({ type: 'change', slotId });
    });
  }

  async pause(key: DownloadKey) {
    await this.withSlot(key.slotId, async () => {
      const record = await this.read(key);
      if (!record?.owner) return;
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
      if (expected !== removalRevision(record)) throw Error('download-changed');
      if (record.owner) this.interrupt(key.slotId, record.owner);
      await this.files.remove(key.slotId, record.fileId);
      await this.db.run('DELETE FROM offline_download WHERE ' + keyColumns, keyValues(key));
      this.channel.postMessage({ type: 'change', slotId: key.slotId });
    });
  }

  async open(key: DownloadKey) {
    const record = await this.withSlot(key.slotId, async () => {
      await this.requireSlot(key.slotId);
      const record = await this.read(key);
      if (record?.phase !== 'ready') throw new Error('missing');
      return record;
    });
    let file;
    try { file = await this.mediaFile(record); }
    catch (reason) {
      if (failure(reason) === 'missing') await this.withSlot(key.slotId, async () => {
        const current = await this.read(key);
        if (current?.fileId !== record.fileId || current.phase !== 'ready') return;
        current.phase = 'partial';
        current.error = 'missing';
        await this.save(current);
      });
      throw reason;
    }
    return this.withSlot(key.slotId, async () => {
      const current = await this.read(key);
      if (current?.fileId !== record.fileId || current.phase !== 'ready') {
        throw new Error('missing');
      }
      const item = record.item;
      const progress = await this.watch.getWatchProgress(key.slotId, key.itemId, item.mediaSourceId ?? item.versionId);
      const position = progress ? (progress.played && progress.positionSeconds >= progress.durationSeconds ? 0 : progress.positionSeconds) : item.position;
      return { item: { ...item, position }, file };
    });
  }

  async savePosition(key: DownloadKey, position: number, duration: number, ended: boolean) {
    await this.withSlot(key.slotId, async () => {
      const record = await this.read(key);
      if (record?.phase !== 'ready' || !Number.isFinite(position) || !Number.isFinite(duration)) return;
      await this.watch.upsertWatchProgress({ slotId: key.slotId, itemId: key.itemId,
        mediaSourceId: record.item.mediaSourceId ?? record.item.versionId,
        positionSeconds: Math.max(0, ended ? duration : position), durationSeconds: Math.max(0, duration), played: ended, synced: false });
    });
  }

  async disconnect(slotId: string, removeAccount: () => Promise<void>) {
    await this.withSlot(slotId, async () => {
      this.interrupt(slotId);
      await removeAccount();
      // SQLite revokes access first. An interrupted or temporarily locked unlink is retried on open.
      await this.files.remove(slotId).catch(() => undefined);
      this.channel.postMessage({ type: 'change', slotId });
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
    await Promise.allSettled(Array.from(this.jobs.values(), job => job.done));
    this.channel.close();
  }
}
