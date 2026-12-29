CREATE TABLE IF NOT EXISTS headset_layout (
    document TEXT PRIMARY KEY NOT NULL CHECK (length(document) > 0),
    projection TEXT NOT NULL CHECK (projection IN ('flat', 'cylinder', '180', '360', 'fisheye', 'cubemap', 'eac', 'cubemap-1x6')),
    packing TEXT NOT NULL CHECK (packing IN ('mono', 'full-sbs', 'half-sbs', 'full-tab', 'half-tab')),
    swap_eyes INTEGER NOT NULL CHECK (swap_eyes IN (0, 1)),
    lens_degrees INTEGER CHECK (lens_degrees BETWEEN 180 AND 220),
    convergence_degrees REAL NOT NULL CHECK (convergence_degrees BETWEEN -2 AND 2)
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS headset_lens (
    document TEXT PRIMARY KEY NOT NULL REFERENCES headset_layout(document) ON DELETE CASCADE,
    model TEXT NOT NULL CHECK (model IN ('equidistant', 'mkx200', 'mkx22', 'vrca220', 'rf52'))
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS connection_slot (
    slot_id TEXT PRIMARY KEY NOT NULL CHECK (length(slot_id) > 0),
    plugin_id TEXT NOT NULL CHECK (length(plugin_id) > 0),
    server_id TEXT NOT NULL,
    server_name TEXT NOT NULL,
    reported_server_name TEXT,
    address TEXT,
    user_id TEXT,
    username TEXT,
    device_id TEXT NOT NULL CHECK (length(device_id) > 0),
    capabilities_json TEXT NOT NULL DEFAULT '[]',
    playable INTEGER NOT NULL CHECK (playable IN (0, 1)),
    is_api_key_admin INTEGER NOT NULL CHECK (is_api_key_admin IN (0, 1)),
    enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
    priority_rank INTEGER NOT NULL DEFAULT 0
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS plugin_storage (
    plugin_id TEXT NOT NULL CHECK (length(plugin_id) > 0),
    instance_slot_id TEXT NOT NULL CHECK (length(instance_slot_id) > 0),
    storage_key TEXT NOT NULL CHECK (length(storage_key) > 0),
    value TEXT NOT NULL,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (plugin_id, instance_slot_id, storage_key)
) WITHOUT ROWID;

-- Playback effects can own settings in a source's account without sharing
-- that source's keys. An unrelated plugin may use the same instance name.
CREATE TABLE IF NOT EXISTS playback_plugin_scope (
    slot_id TEXT NOT NULL,
    plugin_id TEXT NOT NULL,
    PRIMARY KEY (slot_id, plugin_id)
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS source_plugin_preference (
    plugin_id TEXT PRIMARY KEY NOT NULL CHECK (length(plugin_id) > 0),
    enabled INTEGER NOT NULL CHECK (enabled IN (0, 1))
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS connection_login (
    slot_id TEXT PRIMARY KEY NOT NULL REFERENCES connection_slot(slot_id) ON DELETE CASCADE,
    revision INTEGER NOT NULL CHECK (revision > 0)
) WITHOUT ROWID;

-- A disable can commit in another window before the account is removed.
-- Recheck both the owning source and any linked effect inside the write.
CREATE VIEW IF NOT EXISTS enabled_connection AS
    SELECT slot_id, plugin_id, COALESCE((SELECT revision FROM connection_login
        WHERE slot_id = connection_slot.slot_id), 0) AS login_revision
    FROM connection_slot WHERE enabled = 1
    AND NOT EXISTS (SELECT 1 FROM source_plugin_preference AS p
        WHERE p.plugin_id = connection_slot.plugin_id AND NOT p.enabled);

-- A verified replacement may move a discovery slot to a different mirror.
-- Apply the endpoint, account grants and only the submitted keys in one
-- statement. The view never stores a second copy of the credentials.
CREATE VIEW IF NOT EXISTS connection_renewal AS
    SELECT slot_id, plugin_id, server_id, user_id, device_id, address, playable,
           is_api_key_admin, username, capabilities_json, NULL AS credentials, NULL AS updated_at
    FROM connection_slot;

CREATE TRIGGER IF NOT EXISTS apply_connection_renewal INSTEAD OF UPDATE ON connection_renewal BEGIN
    UPDATE connection_slot SET address = NEW.address, username = NEW.username,
        capabilities_json = NEW.capabilities_json WHERE slot_id = OLD.slot_id;
    INSERT INTO connection_login (slot_id, revision) VALUES (OLD.slot_id, 1)
        ON CONFLICT(slot_id) DO UPDATE SET revision = revision + 1;
    INSERT INTO plugin_storage (plugin_id, instance_slot_id, storage_key, value, updated_at)
        SELECT OLD.plugin_id, OLD.slot_id, key, value, NEW.updated_at FROM json_each(NEW.credentials) WHERE 1
        ON CONFLICT(plugin_id, instance_slot_id, storage_key) DO UPDATE SET
            value = excluded.value, updated_at = excluded.updated_at;
END;

CREATE VIEW IF NOT EXISTS enabled_plugin_scope AS
    SELECT slot_id, plugin_id, login_revision FROM enabled_connection
    UNION ALL
    SELECT account.slot_id, scope.plugin_id, account.login_revision
    FROM enabled_connection AS account JOIN playback_plugin_scope AS scope ON account.slot_id = scope.slot_id
    WHERE NOT EXISTS (SELECT 1 FROM source_plugin_preference AS p
        WHERE p.plugin_id = scope.plugin_id AND NOT p.enabled);

CREATE TRIGGER IF NOT EXISTS cleanup_playback_plugins AFTER DELETE ON connection_slot BEGIN
    DELETE FROM plugin_storage WHERE instance_slot_id = OLD.slot_id AND plugin_id IN
        (SELECT plugin_id FROM playback_plugin_scope WHERE slot_id = OLD.slot_id);
    DELETE FROM playback_plugin_scope WHERE slot_id = OLD.slot_id;
END;

CREATE TABLE IF NOT EXISTS media_cache (
    slot_id TEXT NOT NULL CHECK (length(slot_id) > 0),
    domain TEXT NOT NULL CHECK (domain IN ('movie', 'series', 'episode', 'album', 'track', 'book', 'photo', 'channel')),
    item_id TEXT NOT NULL CHECK (length(item_id) > 0),
    title TEXT NOT NULL,
    premiere_date TEXT,
    latest_episode_aired_at TEXT,
    provider_ids_json TEXT NOT NULL DEFAULT '{}',
    payload_json TEXT NOT NULL,
    cached_at INTEGER NOT NULL,
    ttl_ms INTEGER NOT NULL CHECK (ttl_ms >= 0),
    PRIMARY KEY (slot_id, domain, item_id)
) WITHOUT ROWID;

CREATE INDEX IF NOT EXISTS idx_media_cache_domain_release
    ON media_cache (domain, COALESCE(latest_episode_aired_at, premiere_date) DESC);

-- A common sequence survives worker restarts and serializes timestamp ties
-- across windows. It contains no account or viewing data.
CREATE TABLE IF NOT EXISTS watch_clock (
    singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
    revision INTEGER NOT NULL CHECK (revision BETWEEN 0 AND 9007199254740991)
);
INSERT INTO watch_clock VALUES (1, 0) ON CONFLICT DO NOTHING;

CREATE TABLE IF NOT EXISTS watch_progress (
    slot_id TEXT NOT NULL CHECK (length(slot_id) > 0),
    item_id TEXT NOT NULL CHECK (length(item_id) > 0),
    media_source_id TEXT NOT NULL CHECK (length(media_source_id) > 0),
    series_id TEXT,
    season_id TEXT,
    position_seconds REAL NOT NULL CHECK (position_seconds >= 0),
    duration_seconds REAL NOT NULL CHECK (duration_seconds >= 0),
    played INTEGER NOT NULL DEFAULT 0 CHECK (played IN (0, 1)),
    revision INTEGER NOT NULL CHECK (revision > 0),
    updated_at INTEGER NOT NULL,
    synced INTEGER NOT NULL DEFAULT 1 CHECK (synced IN (0, 1)),
    PRIMARY KEY (slot_id, item_id, media_source_id)
) WITHOUT ROWID;

CREATE INDEX IF NOT EXISTS idx_watch_progress_unsynced
    ON watch_progress (synced, updated_at) WHERE synced = 0;

-- A checkpoint takes the next number in the same statement as its UPSERT.
-- A manual mark has already reserved its number before the remote request.
CREATE TRIGGER IF NOT EXISTS advance_watch_clock BEFORE INSERT ON watch_progress BEGIN
    UPDATE watch_clock SET revision = NEW.revision WHERE revision < NEW.revision;
END;

CREATE TABLE IF NOT EXISTS watch_event_outbox (
    target_slot_id TEXT NOT NULL REFERENCES connection_slot(slot_id) ON DELETE CASCADE,
    origin_slot_id TEXT NOT NULL REFERENCES connection_slot(slot_id) ON DELETE CASCADE,
    event_id TEXT NOT NULL,
    updated_at INTEGER NOT NULL,
    payload_json TEXT NOT NULL,
    sent INTEGER NOT NULL DEFAULT 0 CHECK (sent IN (0, 1)),
    PRIMARY KEY (target_slot_id, event_id)
) WITHOUT ROWID;

CREATE INDEX IF NOT EXISTS idx_watch_event_outbox_pending
    ON watch_event_outbox (target_slot_id, updated_at, event_id) WHERE sent = 0;

CREATE TABLE IF NOT EXISTS watch_sync_destination (
    origin_slot_id TEXT PRIMARY KEY NOT NULL REFERENCES connection_slot(slot_id) ON DELETE CASCADE,
    target_slot_id TEXT REFERENCES connection_slot(slot_id) ON DELETE SET NULL
);

CREATE TRIGGER IF NOT EXISTS cleanup_watch_event_outbox AFTER DELETE ON connection_slot BEGIN
    DELETE FROM watch_event_outbox WHERE origin_slot_id = OLD.slot_id OR target_slot_id = OLD.slot_id;
END;

CREATE TRIGGER IF NOT EXISTS cleanup_watch_sync_destination AFTER DELETE ON connection_slot BEGIN
    DELETE FROM watch_sync_destination WHERE origin_slot_id = OLD.slot_id;
    UPDATE watch_sync_destination SET target_slot_id = NULL WHERE target_slot_id = OLD.slot_id;
END;

CREATE TABLE IF NOT EXISTS offline_download (
    slot_id TEXT NOT NULL REFERENCES connection_slot(slot_id) ON DELETE CASCADE,
    item_id TEXT NOT NULL,
    version_id TEXT NOT NULL,
    manifest TEXT NOT NULL,
    PRIMARY KEY (slot_id, item_id, version_id)
) WITHOUT ROWID;

CREATE TRIGGER IF NOT EXISTS cleanup_offline_download AFTER DELETE ON connection_slot BEGIN
    DELETE FROM offline_download WHERE slot_id = OLD.slot_id;
END;

-- A retained tail still owns the ordered edition when its head is gone.
-- Check this projection while claiming a new file under the account lock.
CREATE VIEW IF NOT EXISTS offline_edition AS
    SELECT slot_id,
           coalesce(json_extract(manifest, '$.item.part.root.itemId'), item_id) AS root_id,
           coalesce(json_extract(manifest, '$.item.part.root.versionId'), version_id) AS root_version,
           json_extract(manifest, '$.item.part.sequence') AS sequence
    FROM offline_download;

-- A successful manual mark clears every applicable resume point, including
-- positions supplied with a download that has never been played locally.
-- Recheck the login and preserve newer playback in the same statement.
CREATE VIEW IF NOT EXISTS played_change AS
    SELECT slot_id, login_revision, NULL AS item_id, NULL AS played, NULL AS requested_at, NULL AS revision
    FROM enabled_connection WHERE 0;

CREATE TRIGGER IF NOT EXISTS apply_played_change INSTEAD OF INSERT ON played_change
WHEN EXISTS (SELECT 1 FROM enabled_connection
             WHERE slot_id = NEW.slot_id AND login_revision = NEW.login_revision)
BEGIN
    UPDATE watch_progress SET position_seconds = 0, played = NEW.played, updated_at = NEW.requested_at,
                              revision = NEW.revision, synced = 1
    WHERE slot_id = NEW.slot_id AND updated_at <= NEW.requested_at AND revision < NEW.revision
      AND NEW.item_id IN (item_id, series_id, season_id);

    INSERT INTO watch_progress (slot_id, item_id, media_source_id, series_id, season_id,
                                position_seconds, duration_seconds, played, updated_at, synced, revision)
    SELECT slot_id, item_id, COALESCE(json_extract(manifest, '$.item.mediaSourceId'), version_id),
           json_extract(manifest, '$.item.seriesId'), json_extract(manifest, '$.item.seasonId'),
           0, json_extract(manifest, '$.item.duration'), NEW.played, NEW.requested_at, 1, NEW.revision
    FROM offline_download
    WHERE slot_id = NEW.slot_id AND json_valid(manifest)
      AND NEW.item_id IN (item_id, json_extract(manifest, '$.item.seriesId'),
                          json_extract(manifest, '$.item.seasonId'), json_extract(manifest, '$.item.part.root.itemId'))
    ON CONFLICT(slot_id, item_id, media_source_id) DO UPDATE SET
        position_seconds = 0, played = excluded.played, updated_at = excluded.updated_at,
        revision = excluded.revision, synced = 1
    WHERE watch_progress.updated_at <= excluded.updated_at AND watch_progress.revision < excluded.revision;
END;

CREATE TABLE IF NOT EXISTS library_preference (
    name TEXT PRIMARY KEY NOT NULL CHECK (length(name) > 0),
    value TEXT NOT NULL
) WITHOUT ROWID;

CREATE TRIGGER IF NOT EXISTS cleanup_connection_slot AFTER DELETE ON connection_slot BEGIN
    DELETE FROM connection_login WHERE slot_id = OLD.slot_id;
    DELETE FROM media_cache WHERE slot_id = OLD.slot_id;
    DELETE FROM watch_progress WHERE slot_id = OLD.slot_id;
    DELETE FROM plugin_storage WHERE plugin_id = OLD.plugin_id AND instance_slot_id = OLD.slot_id;
    DELETE FROM library_preference WHERE name = 'active_slot' AND value = OLD.slot_id;
END;

CREATE TRIGGER IF NOT EXISTS cleanup_preferred_slot AFTER DELETE ON connection_slot BEGIN
    DELETE FROM library_preference WHERE name = 'preferred_slot' AND value = OLD.slot_id;
END;
