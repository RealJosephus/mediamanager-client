import {
  canReportPlaybackToSlot, canSyncCrossSourceStateToSlot, isPersonalMediaSlot, normalizeProviderIds, type ConnectionSlot,
} from '@mediamanager/host-core';
import type { CrossSourceWatchEvent, HostCapability, MediaDomain, ProviderIds } from '@mediamanager/plugin-sdk';
import type { ClientMediaStore } from '@mediamanager/sqlite-engine';

export { StageCoordinator, type HostRenderStage, type StageBackend, type StageTransitionHooks } from './render-stage.ts';

/** A library host can route watch events. Receiving them is a separate, account-bound grant. */
export function librarySourceCapabilities(platform: ReadonlySet<HostCapability>): ReadonlySet<HostCapability> {
  return new Set<HostCapability>([...platform, 'crossSourceSyncHub']);
}

export interface WatchProgressMutation {
  originSlot: ConnectionSlot;
  itemId: string;
  mediaSourceId: string;
  seriesId?: string;
  seasonId?: string;
  domain: MediaDomain;
  providerIds?: ProviderIds;
  editionKey?: string;
  positionSeconds: number;
  durationSeconds: number;
  played: boolean;
  favorite?: boolean;
  updatedAt?: number;
  originSynced?: boolean;
}

export interface WatchSyncTransport {
  reportToOriginSlot?(
    slot: ConnectionSlot,
    record: { itemId: string; mediaSourceId: string; positionSeconds: number; durationSeconds: number; played: boolean },
  ): Promise<void>;
  forwardCrossSourceEvents?(hubSlot: ConnectionSlot, events: readonly CrossSourceWatchEvent[],
    originSlotIds?: readonly string[]): Promise<{ accepted: number }>;
}

type WatchSyncPersistence = Pick<ClientMediaStore, 'upsertWatchProgress' | 'markWatchProgressSynced' | 'listUnsyncedWatchProgress' | 'nextWatchRevision'
  | 'enqueueWatchEvent' | 'pendingWatchEvents' | 'acknowledgeWatchEvents'>;

function watchRecipient(origin: ConnectionSlot, slots: readonly ConnectionSlot[],
  allowedOriginsByTarget?: ReadonlyMap<string, readonly string[]>) {
  if (!isPersonalMediaSlot(origin) || !origin.userId) return;
  const recipients = slots.filter(target => target.serverId !== origin.serverId
    && canSyncCrossSourceStateToSlot(origin.slotId, target)
    && (!allowedOriginsByTarget || allowedOriginsByTarget.get(target.slotId)?.includes(origin.slotId)));
  // Ambiguous routes must be resolved by the account picker before enqueue or replay.
  if (recipients.length === 1) return recipients[0];
}

/**
 * Offline-resilient watch progress queue and capability-gated cross-source sync engine.
 * Guarantees zero cross-server write-back to third-party stealth servers: origin playback updates
 * go exclusively to the single streaming server, while cross-source aggregation events are
 * forwarded ONLY to connected slots declaring `crossSourceSyncHub` with edition-scoped idempotency.
 */
export class WatchSyncEngine {
  readonly #store: WatchSyncPersistence;
  readonly #transport: WatchSyncTransport;
  readonly #now: () => number;
  readonly #createId: () => string;

  constructor(store: WatchSyncPersistence, transport: WatchSyncTransport, now: () => number = Date.now,
    createId: () => string = () => Array.from(crypto.getRandomValues(new Uint8Array(16)), byte => byte.toString(16).padStart(2, '0')).join('')) {
    this.#store = store;
    this.#transport = transport;
    this.#now = now;
    this.#createId = createId;
  }

  async recordProgress(mutation: WatchProgressMutation, allSlots: readonly ConnectionSlot[] | (() => Promise<readonly ConnectionSlot[]>),
    { forward = true, defer = false } = {}): Promise<{
    revision: number | null;
    originSynced: boolean;
    forwardedHubSlots: string[];
  }> {
    const updatedAt = mutation.updatedAt ?? this.#now();
    const revision = await this.#store.upsertWatchProgress({
      slotId: mutation.originSlot.slotId,
      itemId: mutation.itemId,
      mediaSourceId: mutation.mediaSourceId,
      ...mutation.seriesId && { seriesId: mutation.seriesId },
      ...mutation.seasonId && { seasonId: mutation.seasonId },
      positionSeconds: mutation.positionSeconds,
      durationSeconds: mutation.durationSeconds,
      played: mutation.played,
      updatedAt,
      synced: mutation.originSynced === true,
    });

    let originSynced = mutation.originSynced === true;
    if (revision === null) return { revision, originSynced, forwardedHubSlots: [] };
    if (!originSynced && canReportPlaybackToSlot(mutation.originSlot.slotId, mutation.originSlot) && this.#transport.reportToOriginSlot) {
      try {
        await this.#transport.reportToOriginSlot(mutation.originSlot, {
          itemId: mutation.itemId,
          mediaSourceId: mutation.mediaSourceId,
          positionSeconds: mutation.positionSeconds,
          durationSeconds: mutation.durationSeconds,
          played: mutation.played,
        });
        await this.#store.markWatchProgressSynced(
          mutation.originSlot.slotId,
          mutation.itemId,
          mutation.mediaSourceId,
          revision,
        );
        originSynced = true;
      } catch {
        // Keep synced=0 in SQLite for deterministic offline replay on reconnect.
      }
    }

    const forwardedHubSlots = forward ? await this.#queueEvent(mutation,
      typeof allSlots === 'function' ? await allSlots() : allSlots, updatedAt, 'playback', defer, revision) : [];
    return { revision, originSynced, forwardedHubSlots };
  }

  /** Queue a committed local playback position without starting a remote playback session. */
  queueSavedPlayback(mutation: WatchProgressMutation & { updatedAt: number; revision: number }, target: ConnectionSlot) {
    return this.#queueEvent(mutation, [target], mutation.updatedAt, 'playback', true, mutation.revision);
  }

  recordFavorite(mutation: WatchProgressMutation & { favorite: boolean }, allSlots: readonly ConnectionSlot[], { defer = false } = {}) {
    return this.#queueEvent(mutation, allSlots, mutation.updatedAt ?? this.#now(), 'favorite', defer);
  }

  async #queueEvent(mutation: WatchProgressMutation, allSlots: readonly ConnectionSlot[], updatedAt: number,
    kind: NonNullable<CrossSourceWatchEvent['kind']>, defer: boolean, revision?: number) {
    const providerIds = normalizeProviderIds(mutation.providerIds);
    if (!Object.keys(providerIds).length || !this.#transport.forwardCrossSourceEvents) return [];
    const { originSlot, itemId, mediaSourceId, domain, durationSeconds, positionSeconds, played, favorite } = mutation;
    const hub = watchRecipient(originSlot, allSlots);
    if (!hub || !originSlot.userId) return [];
    const editionKey = mutation.editionKey ?? `${mediaSourceId}@${Math.round(durationSeconds)}`;
    // Both SQLite replay and the receiver break timestamp ties by event ID.
    // Keep the database order across workers and restarts without changing the source timestamp.
    const eventId = String(revision ?? await this.#store.nextWatchRevision()).padStart(16, '0') + '-' + this.#createId();
    const crossSourceEvent: CrossSourceWatchEvent = {
      eventId, originServerId: originSlot.serverId, originProfileId: originSlot.userId,
      originItemId: itemId, domain, providerIds, editionKey, kind, positionSeconds, durationSeconds, played, favorite, updatedAt,
    };
    await this.#store.enqueueWatchEvent(hub.slotId, originSlot.slotId, crossSourceEvent);
    if (defer) return [];
    const delivered = await this.#sendPending(hub, [originSlot.slotId]);
    return delivered.includes(eventId) ? [hub.slotId] : [];
  }

  async #sendPending(target: ConnectionSlot, originSlotIds?: readonly string[]) {
    const forward = this.#transport.forwardCrossSourceEvents;
    const delivered: string[] = [];
    if (!forward || originSlotIds?.length === 0) return delivered;
    try {
      for (;;) {
        const batch = await this.#store.pendingWatchEvents(target.slotId, originSlotIds);
        if (!batch.length) break;
        const reply = await forward(target, batch, originSlotIds);
        if (reply.accepted !== batch.length) break;
        const eventIds = batch.map(event => event.eventId);
        await this.#store.acknowledgeWatchEvents(target.slotId, eventIds);
        delivered.push(...eventIds);
      }
    } catch { /* Leave unacknowledged writes in SQLite for retry. */ }
    return delivered;
  }

  async flushOfflineQueue(allSlots: readonly ConnectionSlot[], allowedOriginsByTarget?: ReadonlyMap<string, readonly string[]>): Promise<{
    replayedOriginCount: number;
    replayedHubCount: number;
  }> {
    const slotById = new Map(allSlots.map(slot => [slot.slotId, slot]));
    let replayedOriginCount = 0;

    if (this.#transport.reportToOriginSlot) {
      for (const item of await this.#store.listUnsyncedWatchProgress()) {
        const slot = slotById.get(item.slotId);
        if (!slot || !canReportPlaybackToSlot(slot.slotId, slot)) continue;
        try {
          await this.#transport.reportToOriginSlot(slot, item);
          await this.#store.markWatchProgressSynced(item.slotId, item.itemId, item.mediaSourceId, item.revision);
          replayedOriginCount++;
        } catch {
          // Leave remaining offline records queued.
        }
      }
    }

    const originsByHub = new Map<ConnectionSlot, string[]>();
    for (const origin of slotById.values()) {
      const target = watchRecipient(origin, allSlots, allowedOriginsByTarget);
      if (!target) continue;
      const sources = originsByHub.get(target) ?? [];
      sources.push(origin.slotId);
      originsByHub.set(target, sources);
    }
    const batches = await Promise.all(Array.from(originsByHub, ([slot, sources]) => this.#sendPending(slot, sources)));
    const replayedHubCount = batches.reduce((count, batch) => count + batch.length, 0);

    return { replayedOriginCount, replayedHubCount };
  }
}

export interface RealtimeSocketLike {
  onMessage(handler: (payload: string) => void): void;
  onClose(handler: () => void): void;
  close(): void;
}

export type RealtimeEvent =
  | { type: 'message'; slotId: string; payload: string }
  | { type: 'reconnected'; slotId: string; syncPlayRejoinRequired: boolean }
  | { type: 'disconnected'; slotId: string };

/**
 * Maintains strictly at most ONE live WebSocket connection per ConnectionSlotId, preventing
 * multi-tab socket fan-out against stealth servers and surfacing explicit SyncPlay rejoin
 * notices after cursorless socket drops.
 */
export class SlotRealtimeCoordinator {
  readonly #openSocket: (slotId: string, url: string) => RealtimeSocketLike;
  readonly #sockets = new Map<string, { url: string; refCount: number; socket: RealtimeSocketLike; connectedOnce: boolean }>();
  readonly #activeSyncPlaySlots = new Set<string>();
  readonly #listeners = new Set<(event: RealtimeEvent) => void>();

  constructor(openSocket: (slotId: string, url: string) => RealtimeSocketLike) {
    this.#openSocket = openSocket;
  }

  activeSocketCount(): number {
    return this.#sockets.size;
  }

  setSyncPlayActive(slotId: string, active: boolean): void {
    if (active) this.#activeSyncPlaySlots.add(slotId);
    else this.#activeSyncPlaySlots.delete(slotId);
  }

  subscribe(listener: (event: RealtimeEvent) => void): () => void {
    this.#listeners.add(listener);
    return () => { this.#listeners.delete(listener); };
  }

  acquireSlot(slotId: string, url: string): () => void {
    const existing = this.#sockets.get(slotId);
    if (existing) {
      existing.refCount++;
      let released = false;
      return () => {
        if (released) return;
        released = true;
        this.#releaseOne(slotId);
      };
    }

    const socket = this.#openSocket(slotId, url);
    const entry = { url, refCount: 1, socket, connectedOnce: true };
    this.#sockets.set(slotId, entry);
    this.#bindSocket(slotId, entry);

    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.#releaseOne(slotId);
    };
  }

  reconnectSlot(slotId: string): boolean {
    const entry = this.#sockets.get(slotId);
    if (!entry) return false;
    try { entry.socket.close(); } catch { /* Ignore closed socket teardown. */ }
    entry.socket = this.#openSocket(slotId, entry.url);
    this.#bindSocket(slotId, entry);
    const syncPlayRejoinRequired = this.#activeSyncPlaySlots.has(slotId);
    if (syncPlayRejoinRequired) this.#activeSyncPlaySlots.delete(slotId);
    this.#emit({ type: 'reconnected', slotId, syncPlayRejoinRequired });
    return true;
  }

  closeAll(): void {
    for (const entry of this.#sockets.values()) {
      try { entry.socket.close(); } catch { /* Ignore close errors. */ }
    }
    this.#sockets.clear();
    this.#activeSyncPlaySlots.clear();
  }

  #bindSocket(slotId: string, entry: { socket: RealtimeSocketLike }) {
    entry.socket.onMessage(payload => {
      if (this.#sockets.get(slotId)?.socket === entry.socket) {
        this.#emit({ type: 'message', slotId, payload });
      }
    });
    entry.socket.onClose(() => {
      if (this.#sockets.get(slotId)?.socket === entry.socket) {
        this.#emit({ type: 'disconnected', slotId });
      }
    });
  }

  #releaseOne(slotId: string) {
    const entry = this.#sockets.get(slotId);
    if (!entry) return;
    entry.refCount--;
    if (entry.refCount <= 0) {
      this.#sockets.delete(slotId);
      this.#activeSyncPlaySlots.delete(slotId);
      try { entry.socket.close(); } catch { /* Ignore close errors. */ }
    }
  }

  #emit(event: RealtimeEvent) {
    for (const listener of this.#listeners) listener(event);
  }
}

export interface ChunkStorageBackend {
  writeChunk(mediaKey: string, chunkIndex: number, data: Uint8Array): Promise<void>;
  readChunk(mediaKey: string, chunkIndex: number): Promise<Uint8Array | null>;
  deleteMedia(mediaKey: string): Promise<void>;
  listMediaKeys(): Promise<string[]>;
}

export interface OfflineMediaMeta {
  mediaKey: string;
  slotId: string;
  itemId: string;
  title: string;
  contentType: string;
  totalBytes: number;
  chunkSizeBytes: number;
  completedChunks: number;
  totalChunks: number;
  temporaryEvictable?: boolean;
}

/**
 * Chunked offline media manager supporting byte-range slice reads across stored chunks
 * (compatible with Web OPFS chunk directories and evictable TV cache notices).
 */
export class OfflineMediaCoordinator {
  readonly #backend: ChunkStorageBackend;
  readonly #chunkSize: number;
  readonly #manifests = new Map<string, OfflineMediaMeta>();

  constructor(backend: ChunkStorageBackend, chunkSizeBytes = 1024 * 1024) {
    if (!Number.isInteger(chunkSizeBytes) || chunkSizeBytes <= 0) {
      throw new Error('chunkSizeBytes must be a positive integer.');
    }
    this.#backend = backend;
    this.#chunkSize = chunkSizeBytes;
  }

  listDownloads(): OfflineMediaMeta[] {
    return [...this.#manifests.values()];
  }

  async storeStream(
    meta: Omit<OfflineMediaMeta, 'chunkSizeBytes' | 'completedChunks' | 'totalChunks'>,
    source: AsyncIterable<Uint8Array>,
    signal?: AbortSignal,
  ): Promise<OfflineMediaMeta> {
    const totalChunks = Math.max(1, Math.ceil(meta.totalBytes / this.#chunkSize));
    const record: OfflineMediaMeta = {
      ...meta,
      chunkSizeBytes: this.#chunkSize,
      completedChunks: 0,
      totalChunks,
    };
    this.#manifests.set(meta.mediaKey, record);

    let chunkIndex = 0;
    let buffered = new Uint8Array(0);
    let writtenBytes = 0;

    try {
      for await (const piece of source) {
        if (signal?.aborted) throw new Error('aborted');
        if (!piece.byteLength) continue;
        const merged = new Uint8Array(buffered.byteLength + piece.byteLength);
        merged.set(buffered, 0);
        merged.set(piece, buffered.byteLength);
        let offset = 0;
        while (merged.byteLength - offset >= this.#chunkSize) {
          const slice = merged.slice(offset, offset + this.#chunkSize);
          await this.#backend.writeChunk(meta.mediaKey, chunkIndex++, slice);
          writtenBytes += slice.byteLength;
          record.completedChunks = chunkIndex;
          offset += this.#chunkSize;
        }
        buffered = merged.slice(offset);
      }
      if (buffered.byteLength > 0) {
        await this.#backend.writeChunk(meta.mediaKey, chunkIndex++, buffered);
        writtenBytes += buffered.byteLength;
      }
      record.totalBytes = writtenBytes;
      record.totalChunks = chunkIndex;
      record.completedChunks = chunkIndex;
      return { ...record };
    } catch (error) {
      this.#manifests.delete(meta.mediaKey);
      await this.#backend.deleteMedia(meta.mediaKey).catch(() => {});
      throw error;
    }
  }

  async readRange(mediaKey: string, startByte: number, endByteInclusive: number): Promise<Uint8Array> {
    const meta = this.#manifests.get(mediaKey);
    if (!meta) throw new Error('Offline media entry not found.');
    if (meta.totalBytes === 0) return new Uint8Array(0);
    const clampedStart = Math.max(0, Math.min(startByte, meta.totalBytes - 1));
    const clampedEnd = Math.max(clampedStart, Math.min(endByteInclusive, meta.totalBytes - 1));
    const length = clampedEnd - clampedStart + 1;
    const output = new Uint8Array(length);

    const firstChunk = Math.floor(clampedStart / meta.chunkSizeBytes);
    const lastChunk = Math.floor(clampedEnd / meta.chunkSizeBytes);
    let writeOffset = 0;

    for (let idx = firstChunk; idx <= lastChunk; idx++) {
      const chunk = await this.#backend.readChunk(mediaKey, idx);
      if (!chunk) throw new Error(`Missing offline chunk ${idx} for ${mediaKey}`);
      const chunkGlobalStart = idx * meta.chunkSizeBytes;
      const sliceStart = Math.max(0, clampedStart - chunkGlobalStart);
      const sliceEnd = Math.min(chunk.byteLength, clampedEnd - chunkGlobalStart + 1);
      if (sliceEnd > sliceStart) {
        const part = chunk.subarray(sliceStart, sliceEnd);
        output.set(part, writeOffset);
        writeOffset += part.byteLength;
      }
    }
    return output.subarray(0, writeOffset);
  }

  async removeDownload(mediaKey: string): Promise<void> {
    this.#manifests.delete(mediaKey);
    await this.#backend.deleteMedia(mediaKey);
  }
}

export function createMemoryChunkBackend(): ChunkStorageBackend {
  const media = new Map<string, Map<number, Uint8Array>>();
  return {
    async writeChunk(mediaKey, chunkIndex, data) {
      let bucket = media.get(mediaKey);
      if (!bucket) {
        bucket = new Map();
        media.set(mediaKey, bucket);
      }
      bucket.set(chunkIndex, new Uint8Array(data));
    },
    async readChunk(mediaKey, chunkIndex) {
      const found = media.get(mediaKey)?.get(chunkIndex);
      return found ? new Uint8Array(found) : null;
    },
    async deleteMedia(mediaKey) {
      media.delete(mediaKey);
    },
    async listMediaKeys() {
      return [...media.keys()];
    },
  };
}
