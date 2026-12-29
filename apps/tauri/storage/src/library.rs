use super::{MediaStore, PluginAccess, WatchProgress};
use rusqlite::{Error, OptionalExtension, Result, params, types::Type};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ConnectionSlot {
    slot_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    login_revision: Option<i64>,
    plugin_id: String,
    server_id: String,
    server_name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    reported_server_name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    address: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    user_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    username: Option<String>,
    device_id: String,
    capabilities: Vec<String>,
    playable: bool,
    is_api_key_admin: bool,
    enabled: bool,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ConnectionRenewal {
    address: Option<String>,
    username: Option<String>,
    capabilities: Vec<String>,
    credentials: std::collections::BTreeMap<String, String>,
}

#[derive(Debug, Deserialize)]
#[serde(
    tag = "operation",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub enum LibraryStorageRequest {
    ListSlots {
        #[serde(default)]
        enabled_only: bool,
    },
    RememberCatalog {
        slot_id: String,
        domain: String,
        entries: Vec<Value>,
        cached_at: i64,
        ttl_ms: i64,
    },
    FindCatalog {
        domain: String,
        ids: Value,
        now: i64,
        scopes: Option<Value>,
    },
    UpsertSlot {
        slot: ConnectionSlot,
    },
    ConfirmConnection {
        slot_id: String,
        login_revision: Option<i64>,
        plugin_id: String,
        server_id: String,
        user_id: Option<String>,
        username: Option<String>,
        device_id: String,
        address: Option<String>,
        playable: bool,
        is_api_key_admin: bool,
        capabilities: Option<Vec<String>>,
        renewal: Option<ConnectionRenewal>,
    },
    DeleteSlot {
        slot_id: String,
    },
    SetConnectionName {
        slot_id: String,
        name: String,
        original: Option<String>,
    },
    SwapPriorities {
        first: String,
        second: String,
    },
    ActiveSlot,
    ReadPreference {
        name: String,
    },
    WritePreference {
        name: String,
        value: Value,
    },
    ReadQualityDefaults,
    WriteQualityDefaults {
        value: String,
    },
    ReadMusicQueue,
    WriteMusicQueue {
        value: String,
    },
    SetActiveSlot {
        slot_id: String,
    },
    PluginEnabledStates,
    PluginGrantStates {
        plugin_ids: Vec<String>,
    },
    SetPluginEnabled {
        plugin_id: String,
        enabled: bool,
        #[serde(default)]
        only_if_unset: bool,
    },
    ResetPluginPreference {
        plugin_id: String,
    },
    UpsertWatchProgress {
        progress: WatchProgress,
    },
    GetWatchProgress {
        slot_id: String,
        item_id: String,
        media_source_id: String,
    },
    ListUnsyncedWatchProgress,
    NextWatchRevision,
    MarkWatchProgressSynced {
        slot_id: String,
        item_id: String,
        media_source_id: String,
        revision: i64,
    },
    ApplyPlayedChange {
        slot_id: String,
        login_revision: i64,
        item_id: String,
        played: bool,
        requested_at: i64,
        revision: i64,
    },
    EnqueueWatchEvent {
        target_slot_id: String,
        origin_slot_id: String,
        event_id: String,
        updated_at: i64,
        payload: String,
    },
    PendingWatchEvents {
        target_slot_id: String,
        origin_slot_ids: Option<Vec<String>>,
    },
    AcknowledgeWatchEvents {
        target_slot_id: String,
        event_ids: Vec<String>,
    },
    WatchSyncDestinations,
    SetWatchSyncDestination {
        origin_slot_id: String,
        target_slot_id: Option<String>,
    },
    LinkPlaybackPlugin {
        plugin_id: String,
        slot_id: String,
    },
    ClearScope {
        plugin_id: String,
        slot_id: String,
    },
    Get {
        plugin_id: String,
        slot_id: String,
        key: String,
        require_connection: bool,
        login_revision: Option<i64>,
    },
    Set {
        plugin_id: String,
        slot_id: String,
        key: String,
        value: String,
        updated_at: i64,
        require_connection: bool,
        login_revision: Option<i64>,
    },
    Delete {
        plugin_id: String,
        slot_id: String,
        key: String,
        require_connection: bool,
        login_revision: Option<i64>,
    },
    ListKeys {
        plugin_id: String,
        slot_id: String,
        require_connection: bool,
        login_revision: Option<i64>,
    },
}

fn validate_scope(plugin_id: &str, slot_id: &str) -> Result<()> {
    let bytes = plugin_id.as_bytes();
    let alphanumeric = |value: &u8| value.is_ascii_lowercase() || value.is_ascii_digit();
    if !(3..=64).contains(&bytes.len())
        || !bytes.first().is_some_and(alphanumeric)
        || !bytes.last().is_some_and(alphanumeric)
        || bytes
            .iter()
            .any(|byte| !alphanumeric(byte) && *byte != b'-')
        || slot_id.is_empty()
        || slot_id.contains(':')
        || slot_id.chars().any(char::is_whitespace)
    {
        return Err(Error::InvalidParameterName(
            "Invalid plugin storage scope".into(),
        ));
    }
    Ok(())
}

fn validate_key(key: &str) -> Result<()> {
    if key.is_empty() || key.contains("::") {
        return Err(Error::InvalidParameterName(
            "Invalid plugin storage key".into(),
        ));
    }
    Ok(())
}

fn check_preference(name: &str, value: Option<&str>) -> Result<()> {
    let mut is_locale_token = false;
    let allowed: &[&str] = match name {
        "preferred_slot" => &[],
        "ui_locale"
        | "format_locale"
        | "metadata_locale"
        | "audio_language_pref"
        | "subtitle_language_pref"
        | "collator_locale" => {
            is_locale_token = true;
            &[]
        }
        "view_scope" => &["all", "single"],
        "discovery_order" | "discovery_series_order" => &["day", "week", "popular", "release"],
        "trending_window" => &["day", "week"],
        "video_shelf_order" | "episode_shelf_order" => &["release", "date-added"],
        "drawer_pinned"
        | "hero_enabled"
        | "danmaku_enabled"
        | "cinema_mode"
        | "detail_poster"
        | "detail_poster_tv"
        | "detail_end_time"
        | "detail_media_info"
        | "spoiler_blur_synopsis"
        | "show_source_badges" => &["true", "false"],
        "admin_theme" | "settings_theme" => &["light", "dark"],
        "reader_theme" => &["light", "sepia", "dark"],
        "reader_spread" => &["auto", "single", "paired"],
        "hour_cycle" => &["auto", "h23", "h12"],
        "subtitle_mode" => &["Default", "Smart", "Always", "OnlyForced", "None"],
        "cjk_glyph_variant" => &["auto", "zh-CN", "zh-TW", "zh-HK", "ja-JP", "ko-KR"],
        _ => return Err(Error::InvalidParameterName("preference".into())),
    };
    if let Some(value) = value {
        let valid_token = !is_locale_token
            || (value.len() <= 64
                && value
                    .bytes()
                    .next()
                    .is_some_and(|b| b.is_ascii_alphanumeric())
                && value
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_'));
        if value.is_empty()
            || value.len() > 256
            || value.contains('\0')
            || !valid_token
            || (!allowed.is_empty() && !allowed.contains(&value))
        {
            return Err(Error::InvalidParameterName("preference value".into()));
        }
    }
    Ok(())
}

fn revoke_plugin(connection: &rusqlite::Connection, plugin_id: &str) -> Result<()> {
    connection.execute(
        "INSERT INTO plugin_revocation (plugin_id, revision) VALUES (?1, 1)
         ON CONFLICT(plugin_id) DO UPDATE SET revision = revision + 1",
        [plugin_id],
    )?;
    Ok(())
}

impl MediaStore {
    pub fn library_storage(&mut self, request: LibraryStorageRequest) -> Result<Value> {
        use LibraryStorageRequest::*;
        match request {
            ListSlots { enabled_only } => {
                let mut statement = self.0.prepare(
                    "SELECT slot_id, plugin_id, server_id, server_name, address, user_id, username,
                            device_id, capabilities_json, playable, is_api_key_admin, enabled, priority_rank, reported_server_name,
                            (SELECT revision FROM connection_login WHERE slot_id = connection_slot.slot_id) AS login_revision
                     FROM connection_slot
                     WHERE ?1 = 0 OR slot_id IN (SELECT slot_id FROM enabled_connection)
                     ORDER BY priority_rank ASC, slot_id ASC",
                )?;
                let rows = statement.query_map([enabled_only], |row| {
                    let capabilities =
                        serde_json::from_str(&row.get::<_, String>(8)?).map_err(|error| {
                            Error::FromSqlConversionFailure(8, Type::Text, Box::new(error))
                        })?;
                    let slot = ConnectionSlot {
                        slot_id: row.get(0)?,
                        login_revision: row.get(14)?,
                        plugin_id: row.get(1)?,
                        server_id: row.get(2)?,
                        server_name: row.get(3)?,
                        reported_server_name: row.get(13)?,
                        address: row.get(4)?,
                        user_id: row.get(5)?,
                        username: row.get(6)?,
                        device_id: row.get(7)?,
                        capabilities,
                        playable: row.get(9)?,
                        is_api_key_admin: row.get(10)?,
                        enabled: row.get(11)?,
                    };
                    let mut value = json!(slot);
                    value["priorityRank"] = json!(row.get::<_, i64>(12)?);
                    Ok(value)
                })?;
                Ok(Value::Array(rows.collect::<Result<Vec<_>>>()?))
            }
            UpsertSlot { slot } => {
                validate_scope(&slot.plugin_id, &slot.slot_id)?;
                let saved = self.0.execute(
                    "INSERT INTO connection_slot (
                       slot_id, plugin_id, server_id, server_name, address, user_id, username, device_id,
                       capabilities_json, playable, is_api_key_admin, enabled, priority_rank, reported_server_name
                     ) SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12,
                       COALESCE((SELECT MAX(priority_rank) + 1 FROM connection_slot), 0), ?13
                     WHERE NOT EXISTS (SELECT 1 FROM source_plugin_preference WHERE plugin_id = ?2 AND NOT enabled)
                     ON CONFLICT(slot_id) DO UPDATE SET
                       plugin_id = excluded.plugin_id, server_id = excluded.server_id, server_name = excluded.server_name,
                       reported_server_name = excluded.reported_server_name,
                       address = excluded.address, user_id = excluded.user_id, username = excluded.username,
                       device_id = excluded.device_id, capabilities_json = excluded.capabilities_json,
                       playable = excluded.playable, is_api_key_admin = excluded.is_api_key_admin, enabled = excluded.enabled",
                    params![slot.slot_id, slot.plugin_id, slot.server_id, slot.server_name, slot.address, slot.user_id,
                        slot.username, slot.device_id, json!(slot.capabilities).to_string(), slot.playable, slot.is_api_key_admin, slot.enabled, slot.reported_server_name],
                )?;
                Ok(Value::Bool(saved == 1))
            }
            ConfirmConnection {
                slot_id,
                login_revision,
                plugin_id,
                server_id,
                user_id,
                username,
                device_id,
                address,
                playable,
                is_api_key_admin,
                capabilities,
                renewal,
            } => {
                validate_scope(&plugin_id, &slot_id)?;
                const MATCH: &str = "slot_id = ?1 AND plugin_id = ?2 AND server_id = ?3 AND user_id IS ?4
                    AND device_id = ?5 AND address IS ?6 AND playable = ?7 AND is_api_key_admin = ?8
                    AND EXISTS (SELECT 1 FROM enabled_connection WHERE slot_id = ?1 AND plugin_id = ?2 AND login_revision = ?9)";
                let revision = login_revision.unwrap_or_default();
                if let Some(next) = renewal {
                    if capabilities.is_some() || username.is_some() {
                        return Err(Error::InvalidParameterName(
                            "Conflicting connection update".into(),
                        ));
                    }
                    for key in next.credentials.keys() {
                        validate_key(key)?;
                    }
                    let accepted = self.0.query_row(
                        &format!("UPDATE connection_renewal SET address = ?10, username = ?11, capabilities_json = ?12,
                            credentials = ?13, updated_at = CAST(unixepoch('subsec') * 1000 AS INTEGER)
                            WHERE {MATCH} RETURNING 1 AS accepted"),
                        params![slot_id, plugin_id, server_id, user_id, device_id, address, playable, is_api_key_admin,
                            revision, next.address, next.username, json!(next.capabilities).to_string(), json!(next.credentials).to_string()],
                        |_| Ok(()),
                    ).optional()?;
                    return Ok(Value::Bool(accepted.is_some()));
                }
                let exists =
                    match capabilities {
                        Some(values) => self.0.execute(
                            &format!(
                                "UPDATE connection_slot SET capabilities_json = ?10, username = ?11 WHERE {MATCH}"
                            ),
                            params![
                                slot_id,
                                plugin_id,
                                server_id,
                                user_id,
                                device_id,
                                address,
                                playable,
                                is_api_key_admin,
                                revision,
                                json!(values).to_string(),
                                username
                            ],
                        )? == 1,
                        None => self.0.query_row(
                            &format!("SELECT EXISTS(SELECT 1 FROM connection_slot WHERE {MATCH})"),
                            params![
                                slot_id,
                                plugin_id,
                                server_id,
                                user_id,
                                device_id,
                                address,
                                playable,
                                is_api_key_admin,
                                revision
                            ],
                            |row| row.get::<_, bool>(0),
                        )?,
                    };
                Ok(Value::Bool(exists))
            }
            DeleteSlot { slot_id } => {
                self.delete_connection_slot(&slot_id)?;
                Ok(Value::Null)
            }
            SetConnectionName {
                slot_id,
                name,
                original,
            } => {
                let updated = self.0.execute(
                    "UPDATE connection_slot SET server_name = ?2, reported_server_name = ?3 WHERE slot_id = ?1",
                    params![slot_id, name, original],
                )?;
                Ok(Value::Bool(updated == 1))
            }
            RememberCatalog {
                slot_id,
                domain,
                entries,
                cached_at,
                ttl_ms,
            } => {
                if !matches!(domain.as_str(), "movie" | "series") || cached_at < 0 || ttl_ms < 0 {
                    return Err(Error::InvalidParameterName("Invalid catalog page".into()));
                }
                self.0.execute(
                    "INSERT INTO media_cache (slot_id, domain, item_id, title, provider_ids_json, payload_json, cached_at, ttl_ms)
                     SELECT ?1, ?2, json_extract(value, '$.itemId'), json_extract(value, '$.title'), json_extract(value, '$.providerIds'),
                       json_patch(CASE WHEN ?2 = 'series' AND json_type(value, '$.episodeOrder') = 'object'
                         THEN json_object('episodeOrder', json_extract(value, '$.episodeOrder')) ELSE '{}' END,
                         json_object('catalogScope', json_extract(value, '$.catalogScope'))), ?4, ?5
                     FROM json_each(?3)
                     WHERE EXISTS (SELECT 1 FROM connection_slot WHERE slot_id = ?1 AND playable AND enabled AND NOT is_api_key_admin)
                     ON CONFLICT(slot_id, domain, item_id) DO UPDATE SET title = excluded.title,
                       payload_json = json_patch(json_remove(media_cache.payload_json, '$.episodeOrder', '$.catalogScope'), excluded.payload_json),
                       provider_ids_json = excluded.provider_ids_json, cached_at = excluded.cached_at, ttl_ms = excluded.ttl_ms
                     WHERE excluded.cached_at >= media_cache.cached_at",
                    params![slot_id, domain, json!(entries).to_string(), cached_at, ttl_ms],
                )?;
                Ok(Value::Null)
            }
            FindCatalog {
                domain,
                ids,
                now,
                scopes,
            } => {
                if !matches!(domain.as_str(), "movie" | "series")
                    || !ids.is_object()
                    || scopes.as_ref().is_some_and(|scope| !scope.is_object())
                {
                    return Err(Error::InvalidParameterName("Invalid catalog lookup".into()));
                }
                let mut statement = self.0.prepare(
                    "SELECT c.slot_id, c.item_id, c.title, c.provider_ids_json,
                       CASE WHEN c.domain = 'series' AND json_type(c.payload_json, '$.episodeOrder') = 'object'
                         THEN json_extract(c.payload_json, '$.episodeOrder') END
                     FROM media_cache c JOIN connection_slot s ON s.slot_id = c.slot_id
                     WHERE c.domain = ?1 AND c.cached_at + c.ttl_ms > ?3 AND s.playable AND s.enabled AND NOT s.is_api_key_admin
                       AND ((?4 IS NULL AND json_extract(c.payload_json, '$.catalogScope') IS NULL)
                         OR EXISTS (SELECT 1 FROM json_each(?4) v WHERE v.key = c.slot_id AND v.value IS json_extract(c.payload_json, '$.catalogScope')))
                       AND EXISTS (SELECT 1 FROM json_each(?2) k WHERE json_extract(c.provider_ids_json, '$.' || k.key) = k.value)
                     ORDER BY c.slot_id, c.item_id",
                )?;
                let scopes = scopes.map(|value| value.to_string());
                let rows =
                    statement.query_map(params![domain, ids.to_string(), now, scopes], |row| {
                        let raw: String = row.get(3)?;
                        let ids: Value = serde_json::from_str(&raw).map_err(|error| {
                            Error::FromSqlConversionFailure(3, Type::Text, Box::new(error))
                        })?;
                        let mut hit = json!({
                            "slotId": row.get::<_, String>(0)?,
                            "itemId": row.get::<_, String>(1)?,
                            "title": row.get::<_, String>(2)?,
                            "providerIds": ids
                        });
                        if let Some(raw) = row.get::<_, Option<String>>(4)? {
                            hit["episodeOrder"] = serde_json::from_str(&raw).map_err(|error| {
                                Error::FromSqlConversionFailure(4, Type::Text, Box::new(error))
                            })?;
                        }
                        Ok(hit)
                    })?;
                Ok(Value::Array(rows.collect::<Result<Vec<_>>>()?))
            }
            SwapPriorities { first, second } => {
                self.0.execute(
                    "WITH ranks AS MATERIALIZED (
                       SELECT slot_id, priority_rank FROM connection_slot WHERE slot_id IN (?1, ?2)
                     ) UPDATE connection_slot SET priority_rank = (SELECT priority_rank FROM ranks WHERE slot_id <> connection_slot.slot_id)
                     WHERE slot_id IN (?1, ?2) AND (SELECT COUNT(*) FROM ranks) = 2", [first, second],
                )?;
                Ok(Value::Null)
            }
            ActiveSlot => {
                let id: Option<String> = self
                    .0
                    .query_row(
                        "SELECT value FROM library_preference WHERE name = 'active_slot'",
                        [],
                        |row| row.get(0),
                    )
                    .optional()?;
                Ok(json!(id))
            }
            SetActiveSlot { slot_id } => {
                self.0.execute(
                    "INSERT INTO library_preference (name, value)
                    SELECT 'active_slot', slot_id FROM connection_slot WHERE slot_id = ?1
                    ON CONFLICT(name) DO UPDATE SET value = excluded.value",
                    [slot_id],
                )?;
                Ok(Value::Null)
            }
            ReadPreference { name } => {
                check_preference(&name, None)?;
                let value: Option<String> = self
                    .0
                    .query_row(
                        "SELECT value FROM library_preference WHERE name = ?1",
                        [&name],
                        |row| row.get(0),
                    )
                    .optional()?;
                check_preference(&name, value.as_deref())?;
                Ok(json!(value))
            }
            WritePreference { name, value } => {
                check_preference(&name, value.as_str())?;
                if value.is_null() {
                    self.0
                        .execute("DELETE FROM library_preference WHERE name = ?1", [name])?;
                } else {
                    let text = value.as_str().ok_or(Error::InvalidQuery)?;
                    self.0.execute(
                        "INSERT INTO library_preference (name, value)
                         VALUES (?1, CASE WHEN ?1 = 'preferred_slot' THEN (SELECT slot_id FROM connection_slot WHERE slot_id = ?2) ELSE ?2 END)
                         ON CONFLICT(name) DO UPDATE SET value = excluded.value",
                        [name.as_str(), text],
                    )?;
                }
                Ok(Value::Null)
            }
            ReadQualityDefaults => {
                let value: Option<String> = self
                    .0
                    .query_row(
                        "SELECT value FROM library_preference WHERE name = 'quality_defaults_v1'",
                        [],
                        |row| row.get(0),
                    )
                    .optional()?;
                Ok(json!(value))
            }
            WriteQualityDefaults { value } => {
                self.0.execute(
                    "INSERT INTO library_preference (name, value) VALUES ('quality_defaults_v1', ?1)
                     ON CONFLICT(name) DO UPDATE SET value = excluded.value",
                    [value],
                )?;
                Ok(Value::Null)
            }
            ReadMusicQueue => {
                let value: Option<String> = self
                    .0
                    .query_row(
                        "SELECT value FROM library_preference WHERE name = 'music_queue_v1'",
                        [],
                        |row| row.get(0),
                    )
                    .optional()?;
                Ok(json!(value))
            }
            WriteMusicQueue { value } => {
                self.0.execute(
                    "INSERT INTO library_preference (name, value) VALUES ('music_queue_v1', ?1)
                     ON CONFLICT(name) DO UPDATE SET value = excluded.value",
                    [value],
                )?;
                Ok(Value::Null)
            }
            PluginEnabledStates => {
                let mut statement = self
                    .0
                    .prepare("SELECT plugin_id, enabled FROM source_plugin_preference")?;
                let states = statement.query_map([], |row| {
                    Ok((row.get::<_, String>(0)?, row.get::<_, bool>(1)?))
                })?;
                Ok(json!(states.collect::<Result<Vec<_>>>()?))
            }
            PluginGrantStates { plugin_ids } => {
                for id in &plugin_ids {
                    validate_scope(id, "default")?;
                }
                let mut statement = self.0.prepare(
                    "SELECT requested.value, pref.enabled, COALESCE(rev.revision, 0)
                     FROM json_each(?1) requested
                     LEFT JOIN source_plugin_preference pref ON pref.plugin_id = requested.value
                     LEFT JOIN plugin_revocation rev ON rev.plugin_id = requested.value
                     ORDER BY requested.key",
                )?;
                let states = statement.query_map([json!(plugin_ids).to_string()], |row| {
                    Ok((
                        row.get::<_, String>(0)?,
                        row.get::<_, Option<bool>>(1)?,
                        row.get::<_, i64>(2)?,
                    ))
                })?;
                Ok(json!(states.collect::<Result<Vec<_>>>()?))
            }
            SetPluginEnabled {
                plugin_id,
                enabled,
                only_if_unset,
            } => {
                let tx = self.0.transaction()?;
                let changed = tx.execute(
                    "INSERT INTO source_plugin_preference (plugin_id, enabled) VALUES (?1, ?2)
                     ON CONFLICT(plugin_id) DO UPDATE SET enabled = excluded.enabled WHERE ?3 = 0",
                    params![plugin_id, enabled, only_if_unset],
                )?;
                if changed > 0 && !enabled {
                    revoke_plugin(&tx, &plugin_id)?;
                }
                tx.commit()?;
                Ok(Value::Null)
            }
            ResetPluginPreference { plugin_id } => {
                let tx = self.0.transaction()?;
                if tx.execute(
                    "DELETE FROM source_plugin_preference WHERE plugin_id = ?1",
                    [&plugin_id],
                )? > 0
                {
                    revoke_plugin(&tx, &plugin_id)?;
                }
                tx.commit()?;
                Ok(Value::Null)
            }
            NextWatchRevision => Ok(json!(self.next_watch_revision()?)),
            UpsertWatchProgress { progress } => Ok(json!(self.upsert_watch_progress(&progress)?)),
            GetWatchProgress {
                slot_id,
                item_id,
                media_source_id,
            } => Ok(json!(self.watch_progress(
                &slot_id,
                &item_id,
                &media_source_id
            )?)),
            ListUnsyncedWatchProgress => {
                let mut statement = self.0.prepare(
                    "SELECT slot_id, item_id, media_source_id, position_seconds, duration_seconds, played, updated_at, synced, series_id, season_id, revision
                     FROM watch_progress WHERE synced = 0 ORDER BY updated_at, revision",
                )?;
                let rows = statement.query_map([], WatchProgress::from_row)?;
                Ok(json!(rows.collect::<Result<Vec<_>>>()?))
            }
            MarkWatchProgressSynced {
                slot_id,
                item_id,
                media_source_id,
                revision,
            } => {
                self.0.execute(
                    "UPDATE watch_progress SET synced = 1
                     WHERE slot_id = ?1 AND item_id = ?2 AND media_source_id = ?3 AND revision = ?4",
                    params![slot_id, item_id, media_source_id, revision],
                )?;
                Ok(Value::Null)
            }
            ApplyPlayedChange {
                slot_id,
                login_revision,
                item_id,
                played,
                requested_at,
                revision,
            } => {
                self.0.execute(
                    "INSERT INTO played_change (slot_id, login_revision, item_id, played, requested_at, revision) VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
                    params![slot_id, login_revision, item_id, played, requested_at, revision],
                )?;
                Ok(Value::Null)
            }
            EnqueueWatchEvent {
                target_slot_id,
                origin_slot_id,
                event_id,
                updated_at,
                payload,
            } => {
                self.0.execute(
                    "INSERT INTO watch_event_outbox (target_slot_id, origin_slot_id, event_id, updated_at, payload_json)
                     SELECT target.slot_id, origin.slot_id, ?3, ?4, ?5 FROM connection_slot target CROSS JOIN connection_slot origin
                     WHERE target.slot_id = ?1 AND target.enabled = 1 AND origin.slot_id = ?2 AND origin.enabled = 1
                     ON CONFLICT(target_slot_id, event_id) DO NOTHING",
                    params![target_slot_id, origin_slot_id, event_id, updated_at, payload],
                )?;
                Ok(Value::Null)
            }
            PendingWatchEvents {
                target_slot_id,
                origin_slot_ids,
            } => {
                let mut statement = self.0.prepare(
                    "SELECT payload_json FROM watch_event_outbox WHERE target_slot_id = ?1 AND sent = 0
                     AND (?2 IS NULL OR origin_slot_id IN (SELECT value FROM json_each(?2)))
                     ORDER BY updated_at, event_id LIMIT 100",
                )?;
                let origins = origin_slot_ids.map(|ids| json!(ids).to_string());
                let rows = statement.query_map(params![target_slot_id, origins], |row| {
                    serde_json::from_str::<Value>(&row.get::<_, String>(0)?).map_err(|error| {
                        Error::FromSqlConversionFailure(0, Type::Text, Box::new(error))
                    })
                })?;
                Ok(json!(rows.collect::<Result<Vec<_>>>()?))
            }
            AcknowledgeWatchEvents {
                target_slot_id,
                event_ids,
            } => {
                self.0.execute(
                    "UPDATE watch_event_outbox SET sent = 1, payload_json = ''
                     WHERE target_slot_id = ?1 AND event_id IN (SELECT value FROM json_each(?2))",
                    params![target_slot_id, json!(event_ids).to_string()],
                )?;
                Ok(Value::Null)
            }
            WatchSyncDestinations => {
                let mut statement = self
                    .0
                    .prepare("SELECT origin_slot_id, target_slot_id FROM watch_sync_destination")?;
                let rows = statement.query_map([], |row| {
                    Ok((row.get::<_, String>(0)?, row.get::<_, Option<String>>(1)?))
                })?;
                Ok(json!(rows.collect::<Result<Vec<_>>>()?))
            }
            SetWatchSyncDestination {
                origin_slot_id,
                target_slot_id,
            } => {
                self.0.execute(
                    "INSERT INTO watch_sync_destination (origin_slot_id, target_slot_id) VALUES (?1, ?2)
                     ON CONFLICT(origin_slot_id) DO UPDATE SET target_slot_id = excluded.target_slot_id",
                    params![origin_slot_id, target_slot_id],
                )?;
                Ok(Value::Null)
            }
            LinkPlaybackPlugin { plugin_id, slot_id } => {
                validate_scope(&plugin_id, &slot_id)?;
                let linked = self.0.execute(
                    "INSERT INTO playback_plugin_scope (slot_id, plugin_id)
                     SELECT slot_id, ?1 FROM enabled_connection WHERE slot_id = ?2 AND plugin_id <> ?1
                       AND NOT EXISTS (SELECT 1 FROM source_plugin_preference WHERE plugin_id = ?1 AND NOT enabled)
                     ON CONFLICT(slot_id, plugin_id) DO UPDATE SET plugin_id = excluded.plugin_id",
                    [plugin_id, slot_id],
                )?;
                Ok(json!(linked == 1))
            }
            ClearScope { plugin_id, slot_id } => {
                validate_scope(&plugin_id, &slot_id)?;
                self.0.execute(
                    "DELETE FROM plugin_storage WHERE plugin_id = ?1 AND instance_slot_id = ?2",
                    [plugin_id, slot_id],
                )?;
                Ok(Value::Null)
            }
            Get {
                plugin_id,
                slot_id,
                key,
                require_connection,
                login_revision,
            } => {
                validate_scope(&plugin_id, &slot_id)?;
                validate_key(&key)?;
                Ok(json!(self.read_plugin_value(
                    &plugin_id,
                    &slot_id,
                    &key,
                    PluginAccess {
                        require_connection,
                        login_revision
                    }
                )?))
            }
            Set {
                plugin_id,
                slot_id,
                key,
                value,
                updated_at,
                require_connection,
                login_revision,
            } => {
                validate_scope(&plugin_id, &slot_id)?;
                validate_key(&key)?;
                self.store_plugin_value(
                    &plugin_id,
                    &slot_id,
                    &key,
                    &value,
                    updated_at,
                    PluginAccess {
                        require_connection,
                        login_revision,
                    },
                )?;
                Ok(Value::Null)
            }
            Delete {
                plugin_id,
                slot_id,
                key,
                require_connection,
                login_revision,
            } => {
                validate_scope(&plugin_id, &slot_id)?;
                validate_key(&key)?;
                self.0.execute("DELETE FROM plugin_storage WHERE plugin_id = ?1 AND instance_slot_id = ?2 AND storage_key = ?3
                    AND (?4 = 0 OR EXISTS (SELECT 1 FROM enabled_plugin_scope WHERE plugin_id = ?1 AND slot_id = ?2
                        AND (?5 IS NULL OR login_revision = ?5)))",
                    params![plugin_id, slot_id, key, require_connection, login_revision])?;
                Ok(Value::Null)
            }
            ListKeys {
                plugin_id,
                slot_id,
                require_connection,
                login_revision,
            } => {
                validate_scope(&plugin_id, &slot_id)?;
                let mut statement = self.0.prepare(
                    "SELECT storage_key FROM plugin_storage WHERE plugin_id = ?1 AND instance_slot_id = ?2
                     AND (?3 = 0 OR EXISTS (SELECT 1 FROM enabled_plugin_scope WHERE plugin_id = ?1 AND slot_id = ?2
                        AND (?4 IS NULL OR login_revision = ?4)))
                     ORDER BY storage_key ASC",
                )?;
                let keys = statement.query_map(
                    params![plugin_id, slot_id, require_connection, login_revision],
                    |row| row.get::<_, String>(0),
                )?;
                Ok(json!(keys.collect::<Result<Vec<_>>>()?))
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn browser_grants_see_other_process_revocations_after_reenable_or_reset() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("windows.sqlite3");
        let mut settings = MediaStore::open(&path).unwrap();
        let mut private = MediaStore::open(&path).unwrap();
        let mut snapshot = || {
            private
                .library_storage(LibraryStorageRequest::PluginGrantStates {
                    plugin_ids: vec!["third-party".into(), "browser".into()],
                })
                .unwrap()
        };
        let set = |store: &mut MediaStore, enabled, only_if_unset| {
            store.library_storage(LibraryStorageRequest::SetPluginEnabled {
                plugin_id: "third-party".into(),
                enabled,
                only_if_unset,
            })
        };
        assert_eq!(
            snapshot(),
            json!([["third-party", null, 0], ["browser", null, 0]])
        );
        set(&mut settings, true, false).unwrap();
        set(&mut settings, false, true).unwrap();
        assert_eq!(
            snapshot(),
            json!([["third-party", true, 0], ["browser", null, 0]])
        );
        set(&mut settings, false, false).unwrap();
        set(&mut settings, true, false).unwrap();
        assert_eq!(
            snapshot(),
            json!([["third-party", true, 1], ["browser", null, 0]])
        );
        settings
            .library_storage(LibraryStorageRequest::ResetPluginPreference {
                plugin_id: "third-party".into(),
            })
            .unwrap();
        assert_eq!(
            snapshot(),
            json!([["third-party", null, 2], ["browser", null, 0]])
        );
        set(&mut settings, true, false).unwrap();
        settings
            .0
            .execute_batch(
                "CREATE TRIGGER reject_revocation BEFORE UPDATE ON plugin_revocation
             BEGIN SELECT RAISE(ABORT, 'storage failed'); END;",
            )
            .unwrap();
        assert!(set(&mut settings, false, false).is_err());
        assert_eq!(
            snapshot(),
            json!([["third-party", true, 2], ["browser", null, 0]])
        );
    }

    #[test]
    fn mirror_and_credentials_roll_back_together_on_storage_failure() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("mirror.sqlite3");
        let mut store = MediaStore::open(&path).unwrap();
        let run = |db: &mut MediaStore, request| {
            db.library_storage(serde_json::from_value(request).unwrap())
        };
        let slot = json!({"slotId":"catalog", "pluginId":"discovery", "deviceId":"screen",
            "serverId":"provider", "serverName":"My library", "address":"https://old.example/",
            "capabilities":["catalog"], "playable":false, "enabled":true, "isApiKeyAdmin":false});
        run(&mut store, json!({"operation":"upsertSlot", "slot":slot})).unwrap();
        store
            .plugin_storage_set("discovery", "catalog", "key", "old", 1)
            .unwrap();
        store.0.execute_batch("CREATE TRIGGER fail_renewal BEFORE INSERT ON plugin_storage WHEN NEW.storage_key = 'settings'
            BEGIN SELECT RAISE(ABORT, 'settings failed'); END;").unwrap();
        let request = json!({"operation":"confirmConnection", "slotId":"catalog", "pluginId":"discovery",
            "serverId":"provider", "deviceId":"screen", "address":"https://old.example/",
            "playable":false, "isApiKeyAdmin":false, "renewal":{"address":"https://new.example/",
            "capabilities":["catalog","metadata"], "credentials":{"key":"new","settings":"fresh"}}});
        let list = json!({"operation":"listSlots"});
        let before = run(&mut store, list.clone()).unwrap();
        assert!(run(&mut store, request.clone()).is_err());
        assert_eq!(run(&mut store, list.clone()).unwrap(), before);
        assert_eq!(
            store
                .plugin_storage_get("discovery", "catalog", "key")
                .unwrap()
                .as_deref(),
            Some("old")
        );
        store.0.execute_batch("DROP TRIGGER fail_renewal").unwrap();
        assert_eq!(run(&mut store, request.clone()).unwrap(), true);
        assert_eq!(run(&mut store, request).unwrap(), false);
        drop(store);
        let mut reopened = MediaStore::open(&path).unwrap();
        let rows = run(&mut reopened, list).unwrap();
        assert_eq!(rows[0]["address"], "https://new.example/");
        assert_eq!(rows[0]["loginRevision"], 1);
        assert_eq!(rows[0]["capabilities"], json!(["catalog", "metadata"]));
        assert_eq!(
            reopened
                .plugin_storage_get("discovery", "catalog", "key")
                .unwrap()
                .as_deref(),
            Some("new")
        );
        assert_eq!(
            reopened
                .plugin_storage_get("discovery", "catalog", "settings")
                .unwrap()
                .as_deref(),
            Some("fresh")
        );
        // A 32-bit device must compare the entire SQLite revision, including its high bits.
        let revision = 4_294_967_297_i64;
        reopened
            .0
            .execute(
                "UPDATE connection_login SET revision = ?1 WHERE slot_id = 'catalog'",
                [revision],
            )
            .unwrap();
        let rows = run(&mut reopened, json!({"operation":"listSlots"})).unwrap();
        assert_eq!(rows[0]["loginRevision"], revision);
        let mut keys = json!({"operation":"listKeys", "slotId":"catalog", "pluginId":"discovery",
            "requireConnection":true, "loginRevision":1});
        assert_eq!(run(&mut reopened, keys.clone()).unwrap(), json!([]));
        keys["loginRevision"] = json!(revision);
        assert_eq!(
            run(&mut reopened, keys).unwrap(),
            json!(["key", "settings"])
        );
    }

    #[test]
    fn guarded_storage_and_capability_refresh_never_recreate_a_logged_out_slot() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("accounts.sqlite3");
        let run = |request| {
            MediaStore::open(&path)
                .unwrap()
                .library_storage(serde_json::from_value(request).unwrap())
                .unwrap()
        };
        let write = json!({"operation":"set", "slotId":"one", "pluginId":"source-fixture",
            "requireConnection":true, "key":"session", "value":"current", "updatedAt":1});
        let read = json!({"operation":"get", "slotId":"one", "pluginId":"source-fixture", "key":"session", "requireConnection":true});
        let mut confirm = json!({"operation":"confirmConnection", "slotId":"one", "pluginId":"source-fixture",
            "serverId":"server", "userId":"viewer", "deviceId":"device", "playable":true, "isApiKeyAdmin":false});
        run(write.clone());
        assert_eq!(run(read.clone()), Value::Null);
        let create = json!({"operation":"upsertSlot", "slot":{
            "slotId":"one", "pluginId":"source-fixture", "serverId":"server", "serverName":"Server",
            "deviceId":"device", "userId":"viewer", "capabilities":["playback"], "playable":true,
            "enabled":true, "isApiKeyAdmin":false
        }});
        assert_eq!(run(create.clone()), true);
        assert_eq!(run(confirm.clone()), true);
        let enabled = json!({"operation":"listSlots", "enabledOnly":true});
        let all = json!({"operation":"listSlots"});
        assert_eq!(run(enabled.clone()), run(all.clone()));
        run(write.clone());
        run(json!({"operation":"setPluginEnabled", "pluginId":"source-fixture", "enabled":false}));
        assert_eq!(run(enabled.clone()), json!([]));
        assert_eq!(run(all.clone())[0]["slotId"], "one");
        assert_eq!(run(create), false);
        assert_eq!(run(confirm.clone()), false);
        let mut stale = confirm.clone();
        stale["renewal"] = json!({"capabilities":["playback"], "credentials":{"session":"stale"}});
        assert_eq!(run(stale), false);
        assert_eq!(run(read.clone()), Value::Null);
        let keys = json!({"operation":"listKeys", "slotId":"one", "pluginId":"source-fixture", "requireConnection":true});
        assert_eq!(run(keys.clone()), json!([]));
        let mut delete = read.clone();
        delete["operation"] = json!("delete");
        run(delete);
        run(json!({"operation":"resetPluginPreference", "pluginId":"source-fixture"}));
        assert_eq!(run(keys), json!(["session"]));
        assert_eq!(run(read.clone()), "current");
        assert_eq!(run(enabled), run(all));
        run(write.clone());
        assert_eq!(run(read.clone()), "current");
        let mut renewal = confirm.clone();
        renewal["renewal"] = json!({"capabilities":["playback"], "credentials":{"session": "fresh", "options": "play"}});
        assert_eq!(run(renewal.clone()), true);
        assert_eq!(run(read.clone()), "fresh");
        assert_eq!(run(renewal.clone()), false);
        assert_eq!(run(confirm.clone()), false);
        let mut old = read.clone();
        old["loginRevision"] = json!(0);
        assert_eq!(run(old.clone()), Value::Null);
        old["operation"] = json!("delete");
        run(old);
        let mut late = write.clone();
        late["loginRevision"] = json!(0);
        run(late);
        assert_eq!(run(read.clone()), "fresh");
        let mut current = read.clone();
        current["loginRevision"] = json!(1);
        assert_eq!(run(current), "fresh");
        confirm["loginRevision"] = json!(1);
        renewal["loginRevision"] = json!(1);
        renewal["userId"] = json!("stranger");
        renewal["renewal"]["credentials"] = json!({"session": "different"});
        assert_eq!(run(renewal), false);
        assert_eq!(run(read.clone()), "fresh");
        run(write.clone());
        confirm["capabilities"] = json!(["catalog"]);
        confirm["username"] = json!("New name");
        confirm["userId"] = json!("stranger");
        assert_eq!(run(confirm.clone()), false);
        assert_eq!(
            run(json!({"operation":"listSlots"}))[0]["capabilities"],
            json!(["playback"])
        );
        confirm["userId"] = json!("viewer");
        assert_eq!(run(confirm.clone()), true);
        assert_eq!(
            run(json!({"operation":"listSlots"}))[0]["username"],
            "New name"
        );
        assert_eq!(
            run(json!({"operation":"listSlots"}))[0]["capabilities"],
            json!(["catalog"])
        );
        let link =
            json!({"operation":"linkPlaybackPlugin","slotId":"one","pluginId":"effect-fixture"});
        let mut effect_write = write.clone();
        let mut effect_read = read.clone();
        effect_write["pluginId"] = json!("effect-fixture");
        effect_read["pluginId"] = json!("effect-fixture");
        run(effect_write.clone());
        assert_eq!(run(effect_read.clone()), Value::Null);
        assert_eq!(run(link.clone()), true);
        assert_eq!(run(link.clone()), true);
        run(effect_write.clone());
        assert_eq!(run(effect_read.clone()), "current");
        run(json!({"operation":"setPluginEnabled", "pluginId":"effect-fixture", "enabled":false}));
        assert_eq!(run(link.clone()), false);
        assert_eq!(run(effect_read.clone()), Value::Null);
        let mut stale = effect_write.clone();
        stale["value"] = json!("stale");
        run(stale);
        assert_eq!(run(read.clone()), "current");
        run(json!({"operation":"resetPluginPreference", "pluginId":"effect-fixture"}));
        assert_eq!(run(effect_read.clone()), "current");
        run(json!({"operation":"deleteSlot", "slotId":"one"}));
        assert_eq!(run(effect_read.clone()), Value::Null);
        assert_eq!(run(link), false);
        run(effect_write);
        assert_eq!(run(effect_read), Value::Null);
        run(write);
        assert_eq!(run(read), Value::Null);
        assert_eq!(run(confirm), false);
        assert_eq!(run(json!({"operation":"listSlots"})), json!([]));
    }

    #[test]
    fn catalog_identity_lookups_respect_domain_expiry_and_logout() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("catalog.sqlite3");
        let execute = |request| {
            MediaStore::open(&path)
                .unwrap()
                .library_storage(serde_json::from_value(request).unwrap())
                .unwrap()
        };
        execute(json!({ "operation": "upsertSlot", "slot": {
            "slotId": "one", "pluginId": "source-fixture", "serverId": "server", "serverName": "Server",
            "deviceId": "viewer", "capabilities": ["playback"], "playable": true, "enabled": true, "isApiKeyAdmin": false
        } }));
        let page = json!({ "operation": "rememberCatalog", "slotId": "one", "domain": "movie",
            "entries": [{ "itemId": "film", "title": "Original", "providerIds": { "imdb": "tt41" } }],
            "cachedAt": 5, "ttlMs": 10 });
        let find = |domain: &str, now: i64| {
            execute(
                json!({ "operation": "findCatalog", "domain": domain, "now": now,
                "ids": { "imdb": "tt41" } }),
            )
        };
        execute(page.clone());
        assert_eq!(find("movie", 14)[0]["itemId"], "film");
        assert_eq!(find("series", 14), json!([]));
        assert_eq!(find("movie", 15), json!([]));
        let mut series = page.clone();
        series["domain"] = json!("series");
        let group = json!({ "kind": "group", "id": "arc-seven" });
        series["entries"][0]["episodeOrder"] = group.clone();
        execute(series.clone());
        assert_eq!(find("series", 14)[0]["episodeOrder"], group);
        let older = series.clone();
        series["cachedAt"] = json!(6);
        series["entries"][0]["episodeOrder"] = json!({ "kind": "dvd" });
        execute(series.clone());
        execute(older);
        assert_eq!(
            find("series", 14)[0]["episodeOrder"],
            json!({ "kind": "dvd" })
        );
        series["cachedAt"] = json!(7);
        series["entries"][0]
            .as_object_mut()
            .unwrap()
            .remove("episodeOrder");
        execute(series);
        assert!(find("series", 14)[0].get("episodeOrder").is_none());
        let visible = |scopes: Value| {
            execute(json!({ "operation": "findCatalog", "domain": "movie",
            "now": 14, "ids": { "imdb": "tt41" }, "scopes": scopes }))
        };
        assert_eq!(visible(json!({ "one": null }))[0]["itemId"], "film");
        assert_eq!(visible(json!({ "one": "first" })), json!([]));
        let mut scoped = page.clone();
        scoped["entries"][0]["catalogScope"] = json!("first");
        execute(scoped);
        assert_eq!(visible(json!({ "one": "first" }))[0]["itemId"], "film");
        assert_eq!(visible(json!({ "other": "first" })), json!([]));
        assert_eq!(visible(json!({ "one": "second" })), json!([]));
        assert_eq!(find("movie", 14), json!([]));
        execute(page.clone());
        assert_eq!(visible(json!({ "one": "first" })), json!([]));
        assert_eq!(find("movie", 14)[0]["itemId"], "film");
        execute(json!({ "operation": "deleteSlot", "slotId": "one" }));
        execute(page);
        assert_eq!(find("movie", 14), json!([]));
    }

    #[test]
    fn music_queue_replaces_and_reopens_through_the_library_bridge() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("music.sqlite3");
        let execute = |store: &mut MediaStore, request| {
            store
                .library_storage(serde_json::from_value(request).unwrap())
                .unwrap()
        };
        let read = json!({ "operation": "readMusicQueue" });
        let saved = json!({ "entries": [{ "slotId": "personal", "key": 1,
            "track": { "id": "track", "title": "Coda", "duration": 120, "position": 0 } }],
            "current": 1, "position": 8.25 })
        .to_string();
        {
            let mut store = MediaStore::open(&path).unwrap();
            assert_eq!(execute(&mut store, read.clone()), Value::Null);
            execute(
                &mut store,
                json!({ "operation": "writeQualityDefaults", "value": "metered" }),
            );
            for value in ["{}", saved.as_str()] {
                execute(
                    &mut store,
                    json!({ "operation": "writeMusicQueue", "value": value }),
                );
            }
        }
        let mut reopened = MediaStore::open(&path).unwrap();
        assert_eq!(execute(&mut reopened, read), saved);
        assert_eq!(
            execute(&mut reopened, json!({ "operation": "readQualityDefaults" })),
            "metered"
        );
    }

    #[test]
    fn reopens_slots_and_preferences_via_the_typed_library_bridge() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("library.sqlite3");
        let slot = |id: &str| {
            json!({
                "slotId": id, "pluginId": "source-fixture", "serverId": "server", "serverName": "Server",
                "deviceId": id, "capabilities": ["playback"], "playable": true, "enabled": true, "isApiKeyAdmin": false,
            })
        };
        let execute = |db: &mut MediaStore, request| {
            db.library_storage(serde_json::from_value(request).unwrap())
                .unwrap()
        };
        {
            let mut store = MediaStore::open(&path).unwrap();
            for name in ["one", "two"] {
                execute(
                    &mut store,
                    json!({ "operation": "upsertSlot", "slot": slot(name) }),
                );
                execute(
                    &mut store,
                    json!({ "operation": "set", "pluginId": "source-fixture", "slotId": name,
                    "key": "session", "value": format!("token-{name}"), "updatedAt": 1, "requireConnection": true }),
                );
            }
            assert_eq!(
                execute(
                    &mut store,
                    json!({ "operation": "setConnectionName",
                    "slotId": "one", "name": "Cinema", "original": "Server" })
                ),
                true
            );
            execute(
                &mut store,
                json!({ "operation": "setActiveSlot", "slotId": "two" }),
            );
            execute(
                &mut store,
                json!({ "operation": "writePreference", "name": "preferred_slot", "value": "two" }),
            );
            execute(
                &mut store,
                json!({ "operation": "writePreference", "name": "admin_theme", "value": "dark" }),
            );
            for (name, value) in [
                ("discovery_order", "popular"),
                ("discovery_series_order", "week"),
                ("trending_window", "day"),
                ("video_shelf_order", "date-added"),
                ("episode_shelf_order", "release"),
                ("show_source_badges", "false"),
            ] {
                execute(
                    &mut store,
                    json!({ "operation": "writePreference", "name": name, "value": value }),
                );
            }
            for (name, value) in [
                ("discovery_order", "unknown"),
                ("trending_window", "popular"),
                ("video_shelf_order", "week"),
                ("show_source_badges", "off"),
                ("admin_theme", "sepia"),
                ("active_slot", "one"),
                ("preferred_slot", "unknown"),
            ] {
                let request =
                    json!({ "operation": "writePreference", "name": name, "value": value });
                assert!(
                    store
                        .library_storage(serde_json::from_value(request).unwrap())
                        .is_err()
                );
            }
            execute(
                &mut store,
                json!({ "operation": "swapPriorities", "first": "one", "second": "two" }),
            );
            execute(
                &mut store,
                json!({ "operation": "setPluginEnabled", "pluginId": "source-metadata", "enabled": true }),
            );
            execute(
                &mut store,
                json!({ "operation": "setPluginEnabled", "pluginId": "source-metadata", "enabled": false, "onlyIfUnset": true }),
            );
            execute(
                &mut store,
                json!({ "operation": "setPluginEnabled", "pluginId": "shader-fixture", "enabled": false }),
            );
            execute(
                &mut store,
                json!({ "operation": "resetPluginPreference", "pluginId": "shader-fixture" }),
            );
            execute(
                &mut store,
                json!({ "operation": "setWatchSyncDestination", "originSlotId": "one", "targetSlotId": "two" }),
            );
            execute(
                &mut store,
                json!({ "operation": "enqueueWatchEvent", "targetSlotId": "two", "originSlotId": "one",
                    "eventId": "record-one", "updatedAt": 1, "payload": "{\"eventId\":\"record-one\"}" }),
            );
        }
        let mut store = MediaStore::open(&path).unwrap();
        let slots = execute(&mut store, json!({ "operation": "listSlots" }));
        assert_eq!(slots[0]["slotId"], "two");
        assert_eq!(slots[1]["slotId"], "one");
        assert_eq!(slots[0]["serverName"], "Server");
        assert_eq!(slots[1]["serverName"], "Cinema");
        assert_eq!(slots[1]["reportedServerName"], "Server");
        assert_eq!(
            execute(
                &mut store,
                json!({ "operation": "setConnectionName",
                "slotId": "one", "name": "Server" })
            ),
            true
        );
        let reset = execute(&mut store, json!({ "operation": "listSlots" }));
        assert_eq!(reset[1]["serverName"], "Server");
        assert!(reset[1].get("reportedServerName").is_none());
        assert_eq!(
            execute(&mut store, json!({ "operation": "activeSlot" })),
            "two"
        );
        assert_eq!(
            execute(&mut store, json!({ "operation": "pluginEnabledStates" })),
            json!([["source-metadata", true]])
        );
        assert_eq!(
            execute(&mut store, json!({ "operation": "watchSyncDestinations" })),
            json!([["one", "two"]])
        );
        assert_eq!(
            execute(
                &mut store,
                json!({ "operation": "pendingWatchEvents", "targetSlotId": "two", "originSlotIds": ["two"] })
            ),
            json!([])
        );
        assert_eq!(
            execute(
                &mut store,
                json!({ "operation": "pendingWatchEvents", "targetSlotId": "two", "originSlotIds": ["one"] })
            ),
            json!([{ "eventId": "record-one" }])
        );
        execute(
            &mut store,
            json!({ "operation": "acknowledgeWatchEvents", "targetSlotId": "two", "eventIds": ["record-one"] }),
        );
        assert_eq!(
            execute(
                &mut store,
                json!({ "operation": "pendingWatchEvents", "targetSlotId": "two" })
            ),
            json!([])
        );
        execute(
            &mut store,
            json!({ "operation": "deleteSlot", "slotId": "two" }),
        );
        assert_eq!(
            execute(&mut store, json!({ "operation": "watchSyncDestinations" })),
            json!([["one", null]])
        );
        for (id, value) in [("one", json!("token-one")), ("two", Value::Null)] {
            assert_eq!(
                execute(
                    &mut store,
                    json!({ "operation": "get", "pluginId": "source-fixture", "slotId": id, "key": "session", "requireConnection": true })
                ),
                value
            );
        }
        assert_eq!(
            execute(&mut store, json!({ "operation": "activeSlot" })),
            Value::Null
        );
        for (name, expected) in [
            ("preferred_slot", Value::Null),
            ("admin_theme", json!("dark")),
            ("discovery_order", json!("popular")),
            ("discovery_series_order", json!("week")),
            ("trending_window", json!("day")),
            ("video_shelf_order", json!("date-added")),
            ("episode_shelf_order", json!("release")),
            ("show_source_badges", json!("false")),
        ] {
            assert_eq!(
                execute(
                    &mut store,
                    json!({ "operation": "readPreference", "name": name })
                ),
                expected
            );
        }
        execute(
            &mut store,
            json!({ "operation": "writePreference", "name": "ui_locale", "value": "zh-TW" }),
        );
        execute(
            &mut store,
            json!({ "operation": "writePreference", "name": "cjk_glyph_variant", "value": "zh-HK" }),
        );
        assert_eq!(
            execute(
                &mut store,
                json!({ "operation": "readPreference", "name": "ui_locale" })
            ),
            json!("zh-TW")
        );
        assert!(
            store
                .library_storage(
                    serde_json::from_value(
                        json!({ "operation": "writePreference", "name": "ui_locale", "value": "bad space" })
                    )
                    .unwrap()
                )
                .is_err()
        );
        assert!(
            serde_json::from_value::<LibraryStorageRequest>(
                json!({"operation": "query", "sql": "SELECT 1"})
            )
            .is_err()
        );
    }
}
