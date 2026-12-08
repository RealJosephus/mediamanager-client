import type { ConnectionSlot, ServerKind } from '@mediamanager/host-core';
import type { MediaDomain, ProviderIds, ScopedStorage } from '@mediamanager/plugin-sdk';

export type SqlValue = string | number | null;
export type SqlRow = Record<string, SqlValue>;

export interface SqlExecutor {
  exec(sql: string): Promise<void> | void;
  query(sql: string, params?: readonly SqlValue[]): Promise<SqlRow[]> | SqlRow[];
  run(sql: string, params?: readonly SqlValue[]): Promise<void> | void;
}

export interface WebSqliteVfsSelection {
  vfs: 'OPFSCoopSyncVFS' | 'IDBBatchAtomicVFS';
  multiTabLocks: boolean;
}

/**
 * Select the web SQLite VFS: OPFSCoopSyncVFS on HTTPS/localhost when OPFS SyncAccessHandle
 * is available (supporting multi-tab Web Locks and Safari handle limits), falling back to
 * IDBBatchAtomicVFS on plain LAN HTTP or browsers lacking OPFS sync handles.
 */
export function selectWebSqliteVfs(capabilities: {
  isSecureContext: boolean;
  hasOpfsSyncAccessHandle: boolean;
  hasWebLocks?: boolean;
}): WebSqliteVfsSelection {
  if (capabilities.isSecureContext && capabilities.hasOpfsSyncAccessHandle) {
    return { vfs: 'OPFSCoopSyncVFS', multiTabLocks: capabilities.hasWebLocks !== false };
  }
  return { vfs: 'IDBBatchAtomicVFS', multiTabLocks: false };
}

export interface WatchProgressRecord {
  slotId: string;
  itemId: string;
  mediaSourceId: string;
  positionSeconds: number;
  durationSeconds: number;
  played: boolean;
  updatedAt: number;
  synced: boolean;
}

export interface CachedMediaRecord {
  slotId: string;
  domain: MediaDomain;
  itemId: string;
  title: string;
  premiereDate?: string;
  latestEpisodeAiredAt?: string;
  providerIds: ProviderIds;
  payload: Record<string, unknown>;
  cachedAt: number;
  ttlMs: number;
}

export const SCHEMA_VERSION = 2;

export async function applyMigrations(
  db: SqlExecutor,
  scripts: { initial: string; v1: string; v2: string },
): Promise<number> {
  const readVersion = async () => {
    const rows = await db.query('PRAGMA user_version');
    return Number(rows[0]?.user_version ?? 0);
  };
  let version = await readVersion();
  if (version < 1) {
    await db.exec(scripts.initial);
    await db.exec(scripts.v1);
    version = await readVersion();
  }
  if (version < 2) {
    await db.exec(scripts.v2);
    version = await readVersion();
  }
  return version;
}

export class ClientMediaStore {
  readonly #db: SqlExecutor;
  readonly #now: () => number;

  constructor(db: SqlExecutor, now: () => number = () => Date.now()) {
    this.#db = db;
    this.#now = now;
  }

  async upsertConnectionSlot(slot: ConnectionSlot, priorityRank = 0): Promise<void> {
    await this.#db.run(
      `INSERT INTO connection_slot (
        slot_id, plugin_id, server_kind, server_id, server_name, address, user_id, username,
        device_id, playable, is_api_key_admin, external_proxy_enabled, danmu_plugin_probe_enabled, enabled, priority_rank
      ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15)
      ON CONFLICT(slot_id) DO UPDATE SET
        plugin_id = excluded.plugin_id, server_kind = excluded.server_kind, server_id = excluded.server_id,
        server_name = excluded.server_name, address = excluded.address, user_id = excluded.user_id,
        username = excluded.username, device_id = excluded.device_id, playable = excluded.playable,
        is_api_key_admin = excluded.is_api_key_admin, external_proxy_enabled = excluded.external_proxy_enabled,
        danmu_plugin_probe_enabled = excluded.danmu_plugin_probe_enabled, enabled = excluded.enabled,
        priority_rank = excluded.priority_rank`,
      [
        slot.slotId, slot.pluginId, slot.serverKind, slot.serverId, slot.serverName,
        slot.address ?? null, slot.userId ?? null, slot.username ?? null, slot.deviceId,
        slot.playable ? 1 : 0, slot.isApiKeyAdmin ? 1 : 0, slot.externalProxyEnabled ? 1 : 0,
        slot.danmuPluginProbeEnabled ? 1 : 0, slot.enabled ? 1 : 0, priorityRank,
      ],
    );
  }

  async listConnectionSlots(): Promise<(ConnectionSlot & { priorityRank: number })[]> {
    const rows = await this.#db.query(
      `SELECT slot_id, plugin_id, server_kind, server_id, server_name, address, user_id, username,
              device_id, playable, is_api_key_admin, external_proxy_enabled, danmu_plugin_probe_enabled, enabled, priority_rank
       FROM connection_slot ORDER BY priority_rank ASC, slot_id ASC`,
    );
    return rows.map(row => ({
      slotId: String(row.slot_id),
      pluginId: String(row.plugin_id),
      serverKind: String(row.server_kind) as ServerKind,
      serverId: String(row.server_id),
      serverName: String(row.server_name),
      address: row.address == null ? undefined : String(row.address),
      userId: row.user_id == null ? undefined : String(row.user_id),
      username: row.username == null ? undefined : String(row.username),
      deviceId: String(row.device_id),
      playable: Number(row.playable) === 1,
      isApiKeyAdmin: Number(row.is_api_key_admin) === 1,
      externalProxyEnabled: Number(row.external_proxy_enabled) === 1,
      danmuPluginProbeEnabled: Number(row.danmu_plugin_probe_enabled) === 1,
      enabled: Number(row.enabled) === 1,
      priorityRank: Number(row.priority_rank),
    }));
  }

  async deleteConnectionSlot(slotId: string): Promise<void> {
    await this.#db.run('DELETE FROM connection_slot WHERE slot_id = ?1', [slotId]);
    await this.#db.run('DELETE FROM media_cache WHERE slot_id = ?1', [slotId]);
    await this.#db.run('DELETE FROM watch_progress WHERE slot_id = ?1', [slotId]);
  }

  scopedPluginStorage(pluginId: string, instanceSlotId: string): ScopedStorage {
    return {
      get: async key => {
        const rows = await this.#db.query(
          'SELECT value FROM plugin_storage WHERE plugin_id = ?1 AND instance_slot_id = ?2 AND storage_key = ?3',
          [pluginId, instanceSlotId, key],
        );
        return rows[0]?.value == null ? null : String(rows[0].value);
      },
      set: async (key, value) => {
        await this.#db.run(
          `INSERT INTO plugin_storage (plugin_id, instance_slot_id, storage_key, value, updated_at)
           VALUES (?1, ?2, ?3, ?4, ?5)
           ON CONFLICT(plugin_id, instance_slot_id, storage_key) DO UPDATE SET
             value = excluded.value, updated_at = excluded.updated_at`,
          [pluginId, instanceSlotId, key, value, this.#now()],
        );
      },
      delete: async key => {
        await this.#db.run(
          'DELETE FROM plugin_storage WHERE plugin_id = ?1 AND instance_slot_id = ?2 AND storage_key = ?3',
          [pluginId, instanceSlotId, key],
        );
      },
      listKeys: async () => {
        const rows = await this.#db.query(
          'SELECT storage_key FROM plugin_storage WHERE plugin_id = ?1 AND instance_slot_id = ?2 ORDER BY storage_key ASC',
          [pluginId, instanceSlotId],
        );
        return rows.map(row => String(row.storage_key));
      },
    };
  }

  async upsertWatchProgress(record: Omit<WatchProgressRecord, 'updatedAt'> & { updatedAt?: number }): Promise<void> {
    const updatedAt = record.updatedAt ?? this.#now();
    await this.#db.run(
      `INSERT INTO watch_progress (slot_id, item_id, media_source_id, position_seconds, duration_seconds, played, updated_at, synced)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)
       ON CONFLICT(slot_id, item_id, media_source_id) DO UPDATE SET
         position_seconds = CASE WHEN excluded.updated_at >= watch_progress.updated_at THEN excluded.position_seconds ELSE watch_progress.position_seconds END,
         duration_seconds = CASE WHEN excluded.updated_at >= watch_progress.updated_at THEN excluded.duration_seconds ELSE watch_progress.duration_seconds END,
         played = CASE WHEN excluded.updated_at >= watch_progress.updated_at THEN excluded.played ELSE watch_progress.played END,
         synced = CASE WHEN excluded.updated_at >= watch_progress.updated_at THEN excluded.synced ELSE watch_progress.synced END,
         updated_at = MAX(watch_progress.updated_at, excluded.updated_at)`,
      [
        record.slotId, record.itemId, record.mediaSourceId,
        record.positionSeconds, record.durationSeconds, record.played ? 1 : 0, updatedAt, record.synced ? 1 : 0,
      ],
    );
  }

  async getWatchProgress(slotId: string, itemId: string, mediaSourceId: string): Promise<WatchProgressRecord | null> {
    const rows = await this.#db.query(
      `SELECT slot_id, item_id, media_source_id, position_seconds, duration_seconds, played, updated_at, synced
       FROM watch_progress WHERE slot_id = ?1 AND item_id = ?2 AND media_source_id = ?3`,
      [slotId, itemId, mediaSourceId],
    );
    const row = rows[0];
    if (!row) return null;
    return {
      slotId: String(row.slot_id),
      itemId: String(row.item_id),
      mediaSourceId: String(row.media_source_id),
      positionSeconds: Number(row.position_seconds),
      durationSeconds: Number(row.duration_seconds),
      played: Number(row.played) === 1,
      updatedAt: Number(row.updated_at),
      synced: Number(row.synced) === 1,
    };
  }

  async listUnsyncedWatchProgress(): Promise<WatchProgressRecord[]> {
    const rows = await this.#db.query(
      `SELECT slot_id, item_id, media_source_id, position_seconds, duration_seconds, played, updated_at, synced
       FROM watch_progress WHERE synced = 0 ORDER BY updated_at ASC`,
    );
    return rows.map(row => ({
      slotId: String(row.slot_id),
      itemId: String(row.item_id),
      mediaSourceId: String(row.media_source_id),
      positionSeconds: Number(row.position_seconds),
      durationSeconds: Number(row.duration_seconds),
      played: Number(row.played) === 1,
      updatedAt: Number(row.updated_at),
      synced: false,
    }));
  }

  async markWatchProgressSynced(slotId: string, itemId: string, mediaSourceId: string, syncedUpTo: number): Promise<void> {
    await this.#db.run(
      `UPDATE watch_progress SET synced = 1
       WHERE slot_id = ?1 AND item_id = ?2 AND media_source_id = ?3 AND updated_at <= ?4`,
      [slotId, itemId, mediaSourceId, syncedUpTo],
    );
  }

  async upsertCachedMedia(record: CachedMediaRecord): Promise<void> {
    await this.#db.run(
      `INSERT INTO media_cache (
        slot_id, domain, item_id, title, premiere_date, latest_episode_aired_at,
        provider_ids_json, payload_json, cached_at, ttl_ms
      ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)
      ON CONFLICT(slot_id, domain, item_id) DO UPDATE SET
        title = excluded.title, premiere_date = excluded.premiere_date,
        latest_episode_aired_at = excluded.latest_episode_aired_at,
        provider_ids_json = excluded.provider_ids_json, payload_json = excluded.payload_json,
        cached_at = excluded.cached_at, ttl_ms = excluded.ttl_ms`,
      [
        record.slotId, record.domain, record.itemId, record.title,
        record.premiereDate ?? null, record.latestEpisodeAiredAt ?? null,
        JSON.stringify(record.providerIds), JSON.stringify(record.payload),
        record.cachedAt, record.ttlMs,
      ],
    );
  }

  async listCachedMedia(domain: MediaDomain): Promise<CachedMediaRecord[]> {
    const rows = await this.#db.query(
      `SELECT slot_id, domain, item_id, title, premiere_date, latest_episode_aired_at,
              provider_ids_json, payload_json, cached_at, ttl_ms
       FROM media_cache WHERE domain = ?1
       ORDER BY COALESCE(latest_episode_aired_at, premiere_date) DESC, title ASC`,
      [domain],
    );
    return rows.map(row => ({
      slotId: String(row.slot_id),
      domain: String(row.domain) as MediaDomain,
      itemId: String(row.item_id),
      title: String(row.title),
      premiereDate: row.premiere_date == null ? undefined : String(row.premiere_date),
      latestEpisodeAiredAt: row.latest_episode_aired_at == null ? undefined : String(row.latest_episode_aired_at),
      providerIds: JSON.parse(String(row.provider_ids_json)) as ProviderIds,
      payload: JSON.parse(String(row.payload_json)) as Record<string, unknown>,
      cachedAt: Number(row.cached_at),
      ttlMs: Number(row.ttl_ms),
    }));
  }
}
