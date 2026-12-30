import type { ConnectionSlot } from '@mediamanager/host-core';
import type { CrossSourceWatchEvent, MediaDomain, ProviderIds, ScopedStorage, SourceDomainCapability, SourceEpisodeOrder } from '@mediamanager/plugin-sdk';

const preferenceChoices = {
  preferred_slot: null,
  view_scope: ['all', 'single'],
  drawer_pinned: ['true', 'false'],
  hero_enabled: ['true', 'false'],
  danmaku_enabled: ['true', 'false'],
  discovery_order: ['day', 'week', 'popular', 'release'],
  discovery_series_order: ['day', 'week', 'popular', 'release'],
  trending_window: ['day', 'week'],
  video_shelf_order: ['release', 'date-added'],
  episode_shelf_order: ['release', 'date-added'],
  cinema_mode: ['true', 'false'],
  detail_poster: ['true', 'false'],
  detail_poster_tv: ['true', 'false'],
  detail_end_time: ['true', 'false'],
  detail_media_info: ['true', 'false'],
  spoiler_blur_synopsis: ['true', 'false'],
  show_source_badges: ['true', 'false'],
  admin_theme: ['light', 'dark'],
  settings_theme: ['dark', 'light'],
  reader_theme: ['light', 'sepia', 'dark'],
  reader_spread: ['auto', 'single', 'paired'],
  ui_locale: null,
  format_locale: null,
  hour_cycle: ['auto', 'h23', 'h12'],
  metadata_locale: null,
  audio_language_pref: null,
  subtitle_language_pref: null,
  subtitle_mode: ['Default', 'Smart', 'Always', 'OnlyForced', 'None'],
  collator_locale: null,
  cjk_glyph_variant: ['auto', 'zh-CN', 'zh-TW', 'zh-HK', 'ja-JP', 'ko-KR'],
} as const;

const localeTokenNames = new Set<PreferenceName>([
  'ui_locale', 'format_locale', 'metadata_locale',
  'audio_language_pref', 'subtitle_language_pref', 'collator_locale',
]);

export type PreferenceName = keyof typeof preferenceChoices;
export type PreferenceValue<K extends PreferenceName> =
  typeof preferenceChoices[K] extends readonly (infer T extends string)[] ? T : string;

export function checkPreference(name: PreferenceName, value?: string | null) {
  if (!Object.hasOwn(preferenceChoices, name)) throw new Error('Invalid preference name');
  if (value === undefined || value === null) return;
  const choices: readonly string[] | null = preferenceChoices[name];
  if (
    typeof value !== 'string' ||
    (choices
      ? !choices.includes(value)
      : !value || value.length > 256 || value.includes('\0') ||
        (localeTokenNames.has(name) && !/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(value)))
  ) {
    throw new Error('Invalid preference value');
  }
}

export type SqlValue = string | number | null;
export type SqlRow = Record<string, SqlValue>;

export interface ConnectionRenewal extends Pick<ConnectionSlot, 'address' | 'username' | 'capabilities'> {
  credentials: Readonly<Record<string, string>>;
}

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
  if (capabilities.isSecureContext && capabilities.hasOpfsSyncAccessHandle && capabilities.hasWebLocks !== false) {
    return { vfs: 'OPFSCoopSyncVFS', multiTabLocks: true };
  }
  return { vfs: 'IDBBatchAtomicVFS', multiTabLocks: false };
}

export interface WatchProgressRecord {
  revision: number;
  slotId: string;
  itemId: string;
  mediaSourceId: string;
  seriesId?: string;
  seasonId?: string;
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
  stale?: boolean;
}

export interface ListCachedMediaOptions {
  includeExpired?: boolean;
  nowMs?: number;
}

export type CatalogIdentity = Pick<CachedMediaRecord, 'itemId' | 'title' | 'providerIds'> & {
  episodeOrder?: SourceEpisodeOrder; catalogScope?: string;
};
export type CatalogScopes = Readonly<Record<string, string | null>>;
export type CatalogDomain = 'movie' | 'series';
export type CatalogHit = CatalogIdentity & { slotId: string };

const SCOPE_PLUGIN_ID_RE = /^[a-z0-9][a-z0-9-]{1,62}[a-z0-9]$/;

function isPlainObj(value: unknown): boolean {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function parseJsonColumn<T>(raw: SqlValue | undefined, column: string, check: (value: unknown) => boolean): T {
  let parsed: unknown;
  try {
    parsed = JSON.parse(String(raw ?? ''));
  } catch {
    throw new Error(`Invalid JSON in SQLite column ${column}.`);
  }
  if (!check(parsed)) {
    throw new Error(`Unexpected JSON shape in SQLite column ${column}.`);
  }
  return parsed as T;
}

function assertFiniteNonNegative(value: number, field: string): void {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    throw new Error(`Invalid ${field}: expected a finite non-negative number.`);
  }
}

export async function initializeSchema(db: SqlExecutor, schemaSql: string): Promise<void> {
  await db.exec(schemaSql);
}

export class ClientMediaStore {
  readonly #db: Pick<SqlExecutor, 'query' | 'run'>;
  readonly #now: () => number;

  constructor(db: Pick<SqlExecutor, 'query' | 'run'>, now: () => number = () => Date.now()) {
    this.#db = db;
    this.#now = now;
  }

  async upsertConnectionSlot(slot: ConnectionSlot, priorityRank: number | null = null): Promise<void> {
    const saved = await this.#db.query(
      `INSERT INTO connection_slot (
        slot_id, plugin_id, server_id, server_name, address, user_id, username,
        device_id, capabilities_json, playable, is_api_key_admin, enabled, priority_rank, reported_server_name
      ) SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12,
        COALESCE(?13, (SELECT MAX(priority_rank) + 1 FROM connection_slot), 0), ?14
      WHERE NOT EXISTS (SELECT 1 FROM source_plugin_preference WHERE plugin_id = ?2 AND NOT enabled)
      ON CONFLICT(slot_id) DO UPDATE SET
        plugin_id = excluded.plugin_id, server_id = excluded.server_id,
        server_name = excluded.server_name, reported_server_name = excluded.reported_server_name,
        address = excluded.address, user_id = excluded.user_id,
        username = excluded.username, device_id = excluded.device_id,
        capabilities_json = excluded.capabilities_json, playable = excluded.playable,
        is_api_key_admin = excluded.is_api_key_admin, enabled = excluded.enabled,
        priority_rank = COALESCE(?13, connection_slot.priority_rank) RETURNING slot_id`,
      [
        slot.slotId, slot.pluginId, slot.serverId, slot.serverName,
        slot.address ?? null, slot.userId ?? null, slot.username ?? null, slot.deviceId,
        JSON.stringify(slot.capabilities), slot.playable ? 1 : 0, slot.isApiKeyAdmin ? 1 : 0,
        slot.enabled ? 1 : 0, priorityRank, slot.reportedServerName ?? null,
      ],
    );
    if (!saved.length) throw Error('forbidden');
  }

  /** A delayed plugin restore may refresh an existing account, but cannot recreate one after logout. */
  async confirmConnection(slot: ConnectionSlot, refresh: boolean | ConnectionRenewal): Promise<boolean> {
    const match = `slot_id = ?1 AND plugin_id = ?2 AND server_id = ?3 AND user_id IS ?4 AND device_id = ?5
      AND address IS ?6 AND playable = ?7 AND is_api_key_admin = ?8
      AND EXISTS (SELECT 1 FROM enabled_connection WHERE slot_id = ?1 AND plugin_id = ?2 AND login_revision = ?9)`;
    const params: SqlValue[] = [slot.slotId, slot.pluginId, slot.serverId, slot.userId ?? null,
      slot.deviceId, slot.address ?? null, slot.playable ? 1 : 0, slot.isApiKeyAdmin ? 1 : 0, slot.loginRevision ?? 0];
    if (typeof refresh === 'object') {
      if (Object.entries(refresh.credentials).some(([key, value]) => !key || key.includes('::') || typeof value !== 'string'))
        throw new Error('Invalid credentials');
      const written = await this.#db.query(
        `UPDATE connection_renewal SET address = ?10, username = ?11, capabilities_json = ?12, credentials = ?13, updated_at = ?14
         WHERE ${match} RETURNING 1 AS accepted`, [...params, refresh.address ?? null, refresh.username ?? null,
          JSON.stringify(refresh.capabilities), JSON.stringify(refresh.credentials), this.#now()]);
      return written.length === 1;
    }
    const rows = refresh
      ? await this.#db.query(`UPDATE connection_slot SET capabilities_json = ?10, username = ?11 WHERE ${match} RETURNING slot_id`,
        [...params, JSON.stringify(slot.capabilities), slot.username ?? null])
      : await this.#db.query(`SELECT slot_id FROM connection_slot WHERE ${match}`, params);
    return rows.length === 1;
  }

  /** Read the connection and the durable plugin switch in one SQLite snapshot for live operations. */
  async listConnectionSlots(scope: 'all' | 'enabled' = 'all'): Promise<(ConnectionSlot & { priorityRank: number })[]> {
    const rows = await this.#db.query(
      `SELECT slot_id, plugin_id, server_id, server_name, reported_server_name, address, user_id, username,
              device_id, capabilities_json, playable, is_api_key_admin, enabled, priority_rank,
              (SELECT revision FROM connection_login WHERE slot_id = connection_slot.slot_id) AS login_revision
       FROM connection_slot
       WHERE ?1 = 0 OR slot_id IN (SELECT slot_id FROM enabled_connection)
       ORDER BY priority_rank ASC, slot_id ASC`, [scope === 'enabled' ? 1 : 0],
    );
    return rows.map(row => ({
      slotId: String(row.slot_id),
      ...row.login_revision != null && { loginRevision: Number(row.login_revision) },
      pluginId: String(row.plugin_id),
      serverId: String(row.server_id),
      serverName: String(row.server_name),
      ...row.reported_server_name != null && { reportedServerName: String(row.reported_server_name) },
      address: row.address == null ? undefined : String(row.address),
      userId: row.user_id == null ? undefined : String(row.user_id),
      username: row.username == null ? undefined : String(row.username),
      deviceId: String(row.device_id),
      capabilities: parseJsonColumn<SourceDomainCapability[]>(row.capabilities_json, 'capabilities_json', Array.isArray),
      playable: Number(row.playable) === 1,
      isApiKeyAdmin: Number(row.is_api_key_admin) === 1,
      enabled: Number(row.enabled) === 1,
      priorityRank: Number(row.priority_rank),
    }));
  }

  async setConnectionName(slotId: string, name: string, original?: string): Promise<boolean> {
    const updated = await this.#db.query(
      'UPDATE connection_slot SET server_name = ?2, reported_server_name = ?3 WHERE slot_id = ?1 RETURNING slot_id',
      [slotId, name, original ?? null],
    );
    return updated.length === 1;
  }

  async deleteConnectionSlot(slotId: string): Promise<void> {
    if (!slotId || /[:\s]/.test(slotId)) throw new Error('Invalid slotId for deleteConnectionSlot.');
    await this.#db.run('DELETE FROM connection_slot WHERE slot_id = ?1', [slotId]);
  }

  async swapConnectionPriorities(first: string, second: string): Promise<void> {
    await this.#db.run(`WITH ranks AS MATERIALIZED (
      SELECT slot_id, priority_rank FROM connection_slot WHERE slot_id IN (?1, ?2)
    ) UPDATE connection_slot SET priority_rank = (SELECT priority_rank FROM ranks WHERE slot_id <> connection_slot.slot_id)
    WHERE slot_id IN (?1, ?2) AND (SELECT COUNT(*) FROM ranks) = 2`, [first, second]);
  }

  async readPreference(name: PreferenceName): Promise<string | null> {
    checkPreference(name);
    const [row] = await this.#db.query('SELECT value FROM library_preference WHERE name = ?1', [name]);
    const value = typeof row?.value === 'string' ? row.value : null;
    checkPreference(name, value);
    return value;
  }

  async writePreference(name: PreferenceName, value: string | null): Promise<void> {
    checkPreference(name, value);
    if (value === null) {
      await this.#db.run('DELETE FROM library_preference WHERE name = ?1', [name]);
      return;
    }
    await this.#db.run(`INSERT INTO library_preference (name, value)
      VALUES (?1, CASE WHEN ?1 = 'preferred_slot' THEN (SELECT slot_id FROM connection_slot WHERE slot_id = ?2) ELSE ?2 END)
      ON CONFLICT(name) DO UPDATE SET value = excluded.value`, [name, value]);
  }

  async activeSlot(): Promise<string | undefined> {
    const [row] = await this.#db.query("SELECT value FROM library_preference WHERE name = 'active_slot'");
    return typeof row?.value === 'string' ? row.value : undefined;
  }

  async readQualityDefaults(): Promise<string | null> {
    const [row] = await this.#db.query("SELECT value FROM library_preference WHERE name = 'quality_defaults_v1'");
    return typeof row?.value === 'string' ? row.value : null;
  }

  async writeQualityDefaults(value: string): Promise<void> {
    await this.#db.run(`INSERT INTO library_preference (name, value) VALUES ('quality_defaults_v1', ?1)
      ON CONFLICT(name) DO UPDATE SET value = excluded.value`, [value]);
  }

  async readMusicQueue(): Promise<string | null> {
    const [row] = await this.#db.query("SELECT value FROM library_preference WHERE name = 'music_queue_v1'");
    return typeof row?.value === 'string' ? row.value : null;
  }

  async writeMusicQueue(value: string): Promise<void> {
    await this.#db.run(`INSERT INTO library_preference (name, value) VALUES ('music_queue_v1', ?1)
      ON CONFLICT(name) DO UPDATE SET value = excluded.value`, [value]);
  }

  async setActiveSlot(slotId: string): Promise<void> {
    await this.#db.run(`INSERT INTO library_preference (name, value)
      SELECT 'active_slot', slot_id FROM connection_slot WHERE slot_id = ?1
      ON CONFLICT(name) DO UPDATE SET value = excluded.value`, [slotId]);
  }

  async listPluginEnabledStates(): Promise<ReadonlyMap<string, boolean>> {
    const rows = await this.#db.query('SELECT plugin_id, enabled FROM source_plugin_preference');
    return new Map(rows.map(row => [String(row.plugin_id), Number(row.enabled) === 1]));
  }

  async setPluginEnabled(pluginId: string, enabled: boolean, onlyIfUnset = false): Promise<void> {
    await this.#db.run(`INSERT INTO source_plugin_preference (plugin_id, enabled) VALUES (?1, ?2)
      ON CONFLICT(plugin_id) DO UPDATE SET enabled = excluded.enabled WHERE ?3 = 0`, [pluginId, enabled ? 1 : 0, onlyIfUnset ? 1 : 0]);
  }

  async resetPluginPreference(pluginId: string): Promise<void> {
    await this.#db.run('DELETE FROM source_plugin_preference WHERE plugin_id = ?1', [pluginId]);
  }

  async linkPlaybackPlugin(pluginId: string, slotId: string): Promise<boolean> {
    const rows = await this.#db.query(
      `INSERT INTO playback_plugin_scope (slot_id, plugin_id)
       SELECT slot_id, ?1 FROM enabled_connection WHERE slot_id = ?2 AND plugin_id <> ?1
         AND NOT EXISTS (SELECT 1 FROM source_plugin_preference WHERE plugin_id = ?1 AND NOT enabled)
       ON CONFLICT(slot_id, plugin_id) DO UPDATE SET plugin_id = excluded.plugin_id RETURNING slot_id`,
      [pluginId, slotId],
    );
    return rows.length === 1;
  }

  async clearPluginStorage(pluginId: string, instanceSlotId: string): Promise<void> {
    await this.#db.run('DELETE FROM plugin_storage WHERE plugin_id = ?1 AND instance_slot_id = ?2', [pluginId, instanceSlotId]);
  }

  scopedPluginStorage(pluginId: string, instanceSlotId: string, requireConnection = false, loginRevision?: number): ScopedStorage {
    if (!SCOPE_PLUGIN_ID_RE.test(pluginId)) throw new Error('Invalid pluginId for scoped storage.');
    if (!instanceSlotId || /[:\s]/.test(instanceSlotId)) throw new Error('Invalid instanceSlotId for scoped storage.');
    const validateKey = (key: string) => {
      if (!key || key.includes('::')) throw new Error('Invalid storage key.');
      return key;
    };
    return {
      get: async key => {
        const rows = await this.#db.query(
          `SELECT value FROM plugin_storage WHERE plugin_id = ?1 AND instance_slot_id = ?2 AND storage_key = ?3
           AND (?4 = 0 OR EXISTS (SELECT 1 FROM enabled_plugin_scope WHERE plugin_id = ?1 AND slot_id = ?2
             AND (?5 IS NULL OR login_revision = ?5)))`,
          [pluginId, instanceSlotId, validateKey(key), requireConnection ? 1 : 0, loginRevision ?? null],
        );
        return rows[0]?.value == null ? null : String(rows[0].value);
      },
      set: async (key, value) => {
        await this.#db.run(
          `INSERT INTO plugin_storage (plugin_id, instance_slot_id, storage_key, value, updated_at)
           SELECT ?1, ?2, ?3, ?4, ?5 WHERE ?6 = 0 OR EXISTS
             (SELECT 1 FROM enabled_plugin_scope WHERE plugin_id = ?1 AND slot_id = ?2 AND (?7 IS NULL OR login_revision = ?7))
           ON CONFLICT(plugin_id, instance_slot_id, storage_key) DO UPDATE SET
             value = excluded.value, updated_at = excluded.updated_at`,
          [pluginId, instanceSlotId, validateKey(key), value, this.#now(), requireConnection ? 1 : 0, loginRevision ?? null],
        );
      },
      delete: async key => {
        await this.#db.run(
          `DELETE FROM plugin_storage WHERE plugin_id = ?1 AND instance_slot_id = ?2 AND storage_key = ?3
           AND (?4 = 0 OR EXISTS (SELECT 1 FROM enabled_plugin_scope WHERE plugin_id = ?1 AND slot_id = ?2
             AND (?5 IS NULL OR login_revision = ?5)))`,
          [pluginId, instanceSlotId, validateKey(key), requireConnection ? 1 : 0, loginRevision ?? null],
        );
      },
      listKeys: async () => {
        const rows = await this.#db.query(
          `SELECT storage_key FROM plugin_storage WHERE plugin_id = ?1 AND instance_slot_id = ?2
           AND (?3 = 0 OR EXISTS (SELECT 1 FROM enabled_plugin_scope WHERE plugin_id = ?1 AND slot_id = ?2
             AND (?4 IS NULL OR login_revision = ?4)))
           ORDER BY storage_key ASC`,
          [pluginId, instanceSlotId, requireConnection ? 1 : 0, loginRevision ?? null],
        );
        return rows.map(row => String(row.storage_key));
      },
    };
  }

  async nextWatchRevision(): Promise<number> {
    const [row] = await this.#db.query('UPDATE watch_clock SET revision = revision + 1 RETURNING revision');
    if (!row) throw Error('Missing watch clock');
    return Number(row.revision);
  }

  async upsertWatchProgress(record: Omit<WatchProgressRecord, 'updatedAt' | 'revision'> & { updatedAt?: number }): Promise<number | null> {
    assertFiniteNonNegative(record.positionSeconds, 'positionSeconds');
    assertFiniteNonNegative(record.durationSeconds, 'durationSeconds');
    const updatedAt = record.updatedAt ?? this.#now();
    if (!Number.isFinite(updatedAt)) throw new Error('Invalid updatedAt: expected a finite timestamp.');
    const [row] = await this.#db.query(
      `INSERT INTO watch_progress (slot_id, item_id, media_source_id, position_seconds, duration_seconds, played, updated_at, synced, series_id, season_id, revision)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, (SELECT revision + 1 FROM watch_clock))
       ON CONFLICT(slot_id, item_id, media_source_id) DO UPDATE SET
         revision = excluded.revision,
         series_id = COALESCE(excluded.series_id, watch_progress.series_id),
         season_id = COALESCE(excluded.season_id, watch_progress.season_id),
         position_seconds = excluded.position_seconds,
         duration_seconds = excluded.duration_seconds,
         played = excluded.played,
         synced = excluded.synced,
         updated_at = excluded.updated_at
       WHERE excluded.updated_at > watch_progress.updated_at
          OR (excluded.updated_at = watch_progress.updated_at AND (watch_progress.synced = 1 OR excluded.synced = 0))
       RETURNING revision`,
      [
        record.slotId, record.itemId, record.mediaSourceId,
        record.positionSeconds, record.durationSeconds, record.played ? 1 : 0, updatedAt, record.synced ? 1 : 0,
        record.seriesId ?? null, record.seasonId ?? null,
      ],
    );
    return row ? Number(row.revision) : null;
  }

  async getWatchProgress(slotId: string, itemId: string, mediaSourceId: string): Promise<WatchProgressRecord | null> {
    const rows = await this.#db.query(
      `SELECT slot_id, item_id, media_source_id, position_seconds, duration_seconds, played, updated_at, synced, series_id, season_id, revision
       FROM watch_progress WHERE slot_id = ?1 AND item_id = ?2 AND media_source_id = ?3`,
      [slotId, itemId, mediaSourceId],
    );
    const row = rows[0];
    if (!row) return null;
    return {
      slotId: String(row.slot_id),
      itemId: String(row.item_id),
      mediaSourceId: String(row.media_source_id),
      ...row.series_id != null && { seriesId: String(row.series_id) },
      ...row.season_id != null && { seasonId: String(row.season_id) },
      revision: Number(row.revision),
      positionSeconds: Number(row.position_seconds),
      durationSeconds: Number(row.duration_seconds),
      played: Number(row.played) === 1,
      updatedAt: Number(row.updated_at),
      synced: Number(row.synced) === 1,
    };
  }

  async listUnsyncedWatchProgress(): Promise<WatchProgressRecord[]> {
    const rows = await this.#db.query(
      `SELECT slot_id, item_id, media_source_id, position_seconds, duration_seconds, played, updated_at, synced, series_id, season_id, revision
       FROM watch_progress WHERE synced = 0 ORDER BY updated_at, revision`,
    );
    return rows.map(row => ({
      slotId: String(row.slot_id),
      itemId: String(row.item_id),
      mediaSourceId: String(row.media_source_id),
      ...row.series_id != null && { seriesId: String(row.series_id) },
      ...row.season_id != null && { seasonId: String(row.season_id) },
      revision: Number(row.revision),
      positionSeconds: Number(row.position_seconds),
      durationSeconds: Number(row.duration_seconds),
      played: Number(row.played) === 1,
      updatedAt: Number(row.updated_at),
      synced: false,
    }));
  }

  async markWatchProgressSynced(slotId: string, itemId: string, mediaSourceId: string, revision: number): Promise<void> {
    await this.#db.run(
      `UPDATE watch_progress SET synced = 1
       WHERE slot_id = ?1 AND item_id = ?2 AND media_source_id = ?3 AND revision = ?4`,
      [slotId, itemId, mediaSourceId, revision],
    );
  }

  async applyPlayedChange(slotId: string, loginRevision: number, itemId: string, played: boolean, requestedAt: number, revision: number): Promise<void> {
    await this.#db.run(
      'INSERT INTO played_change (slot_id, login_revision, item_id, played, requested_at, revision) VALUES (?1, ?2, ?3, ?4, ?5, ?6)',
      [slotId, loginRevision, itemId, played ? 1 : 0, requestedAt, revision],
    );
  }

  async enqueueWatchEvent(targetSlotId: string, originSlotId: string, event: CrossSourceWatchEvent): Promise<void> {
    await this.#db.run(`INSERT INTO watch_event_outbox (target_slot_id, origin_slot_id, event_id, updated_at, payload_json)
      SELECT target.slot_id, origin.slot_id, ?3, ?4, ?5 FROM connection_slot target CROSS JOIN connection_slot origin
      WHERE target.slot_id = ?1 AND target.enabled = 1 AND origin.slot_id = ?2 AND origin.enabled = 1
      ON CONFLICT(target_slot_id, event_id) DO NOTHING`,
    [targetSlotId, originSlotId, event.eventId, event.updatedAt, JSON.stringify(event)]);
  }

  async pendingWatchEvents(targetSlotId: string, originSlotIds?: readonly string[]): Promise<CrossSourceWatchEvent[]> {
    const rows = await this.#db.query(`SELECT payload_json FROM watch_event_outbox WHERE target_slot_id = ?1 AND sent = 0
      AND (?2 IS NULL OR origin_slot_id IN (SELECT value FROM json_each(?2)))
      ORDER BY updated_at, event_id LIMIT 100`, [targetSlotId, originSlotIds ? JSON.stringify(originSlotIds) : null]);
    return rows.map(({ payload_json }) => parseJsonColumn<CrossSourceWatchEvent>(payload_json, 'payload_json',
      value => !!value && typeof value === 'object' && typeof Reflect.get(value, 'eventId') === 'string'));
  }

  async acknowledgeWatchEvents(targetSlotId: string, eventIds: readonly string[]): Promise<void> {
    if (!eventIds.length) return;
    await this.#db.run(`UPDATE watch_event_outbox SET sent = 1, payload_json = ''
      WHERE target_slot_id = ?1 AND event_id IN (SELECT value FROM json_each(?2))`, [targetSlotId, JSON.stringify(eventIds)]);
  }

  async watchSyncDestinations(): Promise<readonly [originSlotId: string, targetSlotId: string | null][]> {
    const rows = await this.#db.query('SELECT origin_slot_id, target_slot_id FROM watch_sync_destination');
    return rows.map(row => [String(row.origin_slot_id), row.target_slot_id == null ? null : String(row.target_slot_id)]);
  }

  async setWatchSyncDestination(originSlotId: string, targetSlotId: string | null): Promise<void> {
    await this.#db.run(`INSERT INTO watch_sync_destination (origin_slot_id, target_slot_id) VALUES (?1, ?2)
      ON CONFLICT(origin_slot_id) DO UPDATE SET target_slot_id = excluded.target_slot_id`, [originSlotId, targetSlotId]);
  }

  /** Recheck the grant in the write itself. A different window may have renewed or disabled the account. */
  async rememberCatalog(slotId: string, domain: CatalogDomain, entries: readonly (CatalogIdentity & { lookupPosition?: number })[],
    cachedAt: number, ttlMs: number, grant?: Pick<ConnectionSlot, 'loginRevision' | 'capabilities'>) {
    assertFiniteNonNegative(cachedAt, 'cachedAt');
    assertFiniteNonNegative(ttlMs, 'ttlMs');
    // A home card may refresh a lookup without knowing its edition order. Keep the
    // position only for the same unexpired identity and visibility scope.
    await this.#db.run(`INSERT INTO media_cache (slot_id, domain, item_id, title, provider_ids_json, payload_json, cached_at, ttl_ms)
      SELECT ?1, ?2, json_extract(value, '$.itemId'), json_extract(value, '$.title'), json_extract(value, '$.providerIds'),
        json_patch(CASE WHEN ?2 = 'series' AND json_type(value, '$.episodeOrder') = 'object'
          THEN json_object('episodeOrder', json_extract(value, '$.episodeOrder')) ELSE '{}' END,
          json_object('catalogScope', json_extract(value, '$.catalogScope'),
            'lookupPosition', json_extract(value, '$.lookupPosition'))), ?4, ?5
      FROM json_each(?3)
      WHERE EXISTS (SELECT 1 FROM connection_slot s JOIN enabled_connection e ON e.slot_id = s.slot_id
        WHERE s.slot_id = ?1 AND s.playable AND NOT s.is_api_key_admin
          AND (?6 IS NULL OR e.login_revision = ?6)
          AND (?7 IS NULL OR ?7 = EXISTS (SELECT 1 FROM json_each(s.capabilities_json) WHERE value = 'playback')))
      ON CONFLICT(slot_id, domain, item_id) DO UPDATE SET title = excluded.title,
        payload_json = json_patch(json_remove(
          CASE WHEN media_cache.provider_ids_json = excluded.provider_ids_json
            AND json_extract(media_cache.payload_json, '$.catalogScope') IS json_extract(excluded.payload_json, '$.catalogScope')
            AND media_cache.cached_at + media_cache.ttl_ms > excluded.cached_at
          THEN media_cache.payload_json ELSE json_remove(media_cache.payload_json, '$.lookupPosition') END,
          '$.episodeOrder', '$.catalogScope'), excluded.payload_json),
        provider_ids_json = excluded.provider_ids_json, cached_at = excluded.cached_at, ttl_ms = excluded.ttl_ms
      WHERE excluded.cached_at >= media_cache.cached_at`, [slotId, domain, JSON.stringify(entries), cachedAt, ttlMs,
        grant ? grant.loginRevision ?? 0 : null, grant ? Number(grant.capabilities.includes('playback')) : null]);
  }

  async findCatalog(domain: CatalogDomain, ids: ProviderIds, now: number, scopes?: CatalogScopes): Promise<CatalogHit[]> {
    const rows = await this.#db.query(`SELECT c.slot_id, c.item_id, c.title, c.provider_ids_json,
        CASE WHEN c.domain = 'series' AND json_type(c.payload_json, '$.episodeOrder') = 'object'
          THEN json_extract(c.payload_json, '$.episodeOrder') END AS episode_order
      FROM media_cache c JOIN connection_slot s ON s.slot_id = c.slot_id JOIN enabled_connection e ON e.slot_id = s.slot_id
      WHERE c.domain = ?1 AND c.cached_at + c.ttl_ms > ?3 AND s.playable AND NOT s.is_api_key_admin
        AND ((?4 IS NULL AND json_extract(c.payload_json, '$.catalogScope') IS NULL)
          OR EXISTS (SELECT 1 FROM json_each(?4) v WHERE v.key = c.slot_id AND v.value IS json_extract(c.payload_json, '$.catalogScope')))
        AND EXISTS (SELECT 1 FROM json_each(?2) k WHERE json_extract(c.provider_ids_json, '$.' || k.key) = k.value)
      ORDER BY c.slot_id, json_extract(c.payload_json, '$.lookupPosition') NULLS LAST, c.item_id`,
      [domain, JSON.stringify(ids), now, scopes ? JSON.stringify(scopes) : null]);
    return rows.map(row => ({ slotId: String(row.slot_id), itemId: String(row.item_id), title: String(row.title),
      ...row.episode_order != null && { episodeOrder: parseJsonColumn<SourceEpisodeOrder>(row.episode_order, 'episode_order', isPlainObj) },
      providerIds: parseJsonColumn<ProviderIds>(row.provider_ids_json, 'provider_ids_json', isPlainObj) }));
  }

  async upsertCachedMedia(record: CachedMediaRecord): Promise<void> {
    assertFiniteNonNegative(record.ttlMs, 'ttlMs');
    if (!Number.isFinite(record.cachedAt)) throw new Error('Invalid cachedAt: expected a finite timestamp.');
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

  async listCachedMedia(domain: MediaDomain, options: ListCachedMediaOptions = {}): Promise<CachedMediaRecord[]> {
    const [order, ui] = await Promise.all([this.readPreference('collator_locale'), this.readPreference('ui_locale')]);
    const locale = order && order !== 'follow-ui' ? order : ui && ui !== 'system' ? ui : undefined;
    let collator: Intl.Collator;
    const sort = { numeric: true, sensitivity: 'base' } as const;
    try { collator = new Intl.Collator(locale, sort); } catch { collator = new Intl.Collator(undefined, sort); }
    const now = options.nowMs ?? this.#now();
    const includeExpired = options.includeExpired === true;
    const rows = includeExpired
      ? await this.#db.query(
          `SELECT slot_id, domain, item_id, title, premiere_date, latest_episode_aired_at,
                  provider_ids_json, payload_json, cached_at, ttl_ms
           FROM media_cache WHERE domain = ?1
           ORDER BY COALESCE(latest_episode_aired_at, premiere_date) DESC, slot_id, item_id`,
          [domain],
        )
      : await this.#db.query(
          `SELECT slot_id, domain, item_id, title, premiere_date, latest_episode_aired_at,
                  provider_ids_json, payload_json, cached_at, ttl_ms
           FROM media_cache WHERE domain = ?1 AND (cached_at + ttl_ms) > ?2
           ORDER BY COALESCE(latest_episode_aired_at, premiere_date) DESC, slot_id, item_id`,
          [domain, now],
        );
    // Keep SQL's stable date and identifier order, reordering titles only within a date.
    for (let start = 0; start < rows.length;) {
      const date = rows[start]!.latest_episode_aired_at ?? rows[start]!.premiere_date;
      let end = start + 1;
      while (end < rows.length && (rows[end]!.latest_episode_aired_at ?? rows[end]!.premiere_date) === date) end++;
      if (end > start + 1) {
        const group = rows.slice(start, end).sort((a, b) => collator.compare(String(a.title), String(b.title)));
        for (const [i, row] of group.entries()) rows[start + i] = row;
      }
      start = end;
    }
    return rows.map(row => {
      const cachedAt = Number(row.cached_at);
      const ttlMs = Number(row.ttl_ms);
      const record: CachedMediaRecord = {
        slotId: String(row.slot_id),
        domain: String(row.domain) as MediaDomain,
        itemId: String(row.item_id),
        title: String(row.title),
        premiereDate: row.premiere_date == null ? undefined : String(row.premiere_date),
        latestEpisodeAiredAt: row.latest_episode_aired_at == null ? undefined : String(row.latest_episode_aired_at),
        providerIds: parseJsonColumn<ProviderIds>(row.provider_ids_json, 'provider_ids_json', isPlainObj),
        payload: parseJsonColumn<Record<string, unknown>>(row.payload_json, 'payload_json', isPlainObj),
        cachedAt,
        ttlMs,
      };
      if (includeExpired) record.stale = cachedAt + ttlMs <= now;
      return record;
    });
  }
}

export type LibraryPersistence = Pick<ClientMediaStore, 'listConnectionSlots' | 'deleteConnectionSlot' | 'setConnectionName'
  | 'rememberCatalog' | 'findCatalog'
  | 'readPreference' | 'writePreference'
  | 'readMusicQueue' | 'writeMusicQueue' | 'readQualityDefaults' | 'writeQualityDefaults'
  | 'swapConnectionPriorities' | 'activeSlot' | 'setActiveSlot' | 'listPluginEnabledStates' | 'setPluginEnabled' | 'resetPluginPreference'
  | 'linkPlaybackPlugin' | 'scopedPluginStorage' | 'clearPluginStorage' | 'upsertWatchProgress' | 'getWatchProgress' | 'listUnsyncedWatchProgress'
  | 'markWatchProgressSynced' | 'nextWatchRevision' | 'applyPlayedChange' | 'enqueueWatchEvent' | 'pendingWatchEvents' | 'acknowledgeWatchEvents'
  | 'watchSyncDestinations' | 'setWatchSyncDestination' | 'confirmConnection'>
  & { upsertConnectionSlot(slot: ConnectionSlot): Promise<void> };

/** Bind only account-backed effects. Local playback has no connection to retire. */
export function playbackPluginStorage(store: Pick<LibraryPersistence, 'scopedPluginStorage' | 'linkPlaybackPlugin'>,
  pluginId: string, slotId: string): ScopedStorage {
  const storage = store.scopedPluginStorage(pluginId, slotId, slotId !== 'local');
  if (slotId === 'local') return storage;
  let linked: Promise<boolean> | undefined;
  async function access<T>(run: () => Promise<T>) {
    if (!await (linked ??= store.linkPlaybackPlugin(pluginId, slotId))) throw Error('closed');
    return run();
  }
  return {
    get: key => access(() => storage.get(key)),
    set: (key, value) => access(() => storage.set(key, value)),
    delete: key => access(() => storage.delete(key)),
    listKeys: () => access(() => storage.listKeys()),
  };
}
