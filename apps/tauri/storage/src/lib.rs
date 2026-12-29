use rusqlite::{Connection, OptionalExtension, Result, Row, params};
use serde::{Deserialize, Serialize};
use std::path::Path;

mod library;
pub mod offline;
pub use library::{ConnectionSlot, LibraryStorageRequest};
#[cfg(feature = "tauri-ipc")]
mod ipc;
#[cfg(feature = "tauri-ipc")]
pub use ipc::LibraryDatabase;

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct HeadsetLayout {
    pub projection: String,
    pub packing: String,
    pub swap_eyes: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub lens_degrees: Option<u16>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub lens_model: Option<String>,
    pub convergence_degrees: f64,
}

pub struct MediaStore(Connection);

#[derive(Default)]
struct PluginAccess {
    require_connection: bool,
    login_revision: Option<i64>,
}

const SCHEMA: &str = include_str!("../../../../packages/sqlite-engine/schema/schema.sql");

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct WatchProgress {
    #[serde(default)]
    pub revision: i64,
    pub slot_id: String,
    pub item_id: String,
    pub media_source_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub series_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub season_id: Option<String>,
    pub position_seconds: f64,
    pub duration_seconds: f64,
    pub played: bool,
    pub updated_at: i64,
    pub synced: bool,
}

impl WatchProgress {
    fn from_row(row: &Row<'_>) -> Result<Self> {
        Ok(Self {
            slot_id: row.get(0)?,
            item_id: row.get(1)?,
            media_source_id: row.get(2)?,
            position_seconds: row.get(3)?,
            duration_seconds: row.get(4)?,
            played: row.get(5)?,
            updated_at: row.get(6)?,
            synced: row.get(7)?,
            series_id: row.get(8)?,
            season_id: row.get(9)?,
            revision: row.get(10)?,
        })
    }
}

impl MediaStore {
    pub fn open(path: &Path) -> Result<Self> {
        let connection = Connection::open(path)?;
        connection.execute_batch(
            "PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA foreign_keys = ON;",
        )?;
        connection.execute_batch(SCHEMA)?;
        // A private browser runs in a separate process. Keep the revocation revision
        // after removing the preference, so reset and re-enable cannot revive a page.
        connection.execute_batch(
            "CREATE TABLE IF NOT EXISTS plugin_revocation (
                plugin_id TEXT PRIMARY KEY NOT NULL,
                revision INTEGER NOT NULL CHECK (revision > 0)
             ) WITHOUT ROWID;",
        )?;
        let store = Self(connection);
        let _ = store.clean_downloads();
        Ok(store)
    }

    pub fn delete_connection_slot(&mut self, slot_id: &str) -> Result<()> {
        self.0
            .execute("DELETE FROM connection_slot WHERE slot_id = ?1", [slot_id])?;
        let _ = self.clean_downloads();
        Ok(())
    }

    pub fn plugin_storage_get(
        &self,
        plugin_id: &str,
        instance_slot_id: &str,
        key: &str,
    ) -> Result<Option<String>> {
        self.read_plugin_value(plugin_id, instance_slot_id, key, PluginAccess::default())
    }

    fn read_plugin_value(
        &self,
        plugin_id: &str,
        instance_slot_id: &str,
        key: &str,
        access: PluginAccess,
    ) -> Result<Option<String>> {
        self.0
            .query_row(
                "SELECT value FROM plugin_storage WHERE plugin_id = ?1 AND instance_slot_id = ?2 AND storage_key = ?3
                 AND (?4 = 0 OR EXISTS (SELECT 1 FROM enabled_plugin_scope WHERE plugin_id = ?1 AND slot_id = ?2
                    AND (?5 IS NULL OR login_revision = ?5)))",
                params![plugin_id, instance_slot_id, key, access.require_connection, access.login_revision],
                |row| row.get(0),
            )
            .optional()
    }

    pub fn plugin_storage_set(
        &self,
        plugin_id: &str,
        instance_slot_id: &str,
        key: &str,
        value: &str,
        updated_at: i64,
    ) -> Result<()> {
        self.store_plugin_value(
            plugin_id,
            instance_slot_id,
            key,
            value,
            updated_at,
            PluginAccess::default(),
        )
    }

    fn store_plugin_value(
        &self,
        plugin_id: &str,
        instance_slot_id: &str,
        key: &str,
        value: &str,
        updated_at: i64,
        access: PluginAccess,
    ) -> Result<()> {
        self.0.execute(
            "INSERT INTO plugin_storage (plugin_id, instance_slot_id, storage_key, value, updated_at)
             SELECT ?1, ?2, ?3, ?4, ?5 WHERE ?6 = 0 OR EXISTS
                (SELECT 1 FROM enabled_plugin_scope WHERE plugin_id = ?1 AND slot_id = ?2 AND (?7 IS NULL OR login_revision = ?7))
             ON CONFLICT(plugin_id, instance_slot_id, storage_key) DO UPDATE SET
             value = excluded.value, updated_at = excluded.updated_at",
            params![plugin_id, instance_slot_id, key, value, updated_at, access.require_connection, access.login_revision],
        )?;
        Ok(())
    }

    pub fn next_watch_revision(&self) -> Result<i64> {
        self.0.query_row(
            "UPDATE watch_clock SET revision = revision + 1 RETURNING revision",
            [],
            |row| row.get(0),
        )
    }

    pub fn upsert_watch_progress(&self, progress: &WatchProgress) -> Result<Option<i64>> {
        if !progress.position_seconds.is_finite()
            || progress.position_seconds < 0.0
            || !progress.duration_seconds.is_finite()
            || progress.duration_seconds < 0.0
        {
            return Err(rusqlite::Error::InvalidParameterName(
                "progress seconds must be finite and non-negative".into(),
            ));
        }
        self.0.query_row(
            "INSERT INTO watch_progress (slot_id, item_id, media_source_id, position_seconds, duration_seconds, played, updated_at, synced, series_id, season_id, revision)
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
             RETURNING revision",
            params![
                progress.slot_id,
                progress.item_id,
                progress.media_source_id,
                progress.position_seconds,
                progress.duration_seconds,
                progress.played,
                progress.updated_at,
                progress.synced,
                progress.series_id,
                progress.season_id,
            ],
            |row| row.get(0),
        ).optional()
    }

    pub fn watch_progress(
        &self,
        slot_id: &str,
        item_id: &str,
        media_source_id: &str,
    ) -> Result<Option<WatchProgress>> {
        self.0
            .query_row(
                "SELECT slot_id, item_id, media_source_id, position_seconds, duration_seconds, played, updated_at, synced, series_id, season_id, revision
                 FROM watch_progress WHERE slot_id = ?1 AND item_id = ?2 AND media_source_id = ?3",
                params![slot_id, item_id, media_source_id],
                WatchProgress::from_row,
            )
            .optional()
    }

    pub fn headset_layout(&self, document: &str) -> Result<Option<HeadsetLayout>> {
        self.0
            .query_row(
                "SELECT projection, packing, swap_eyes, lens_degrees, convergence_degrees, model
             FROM headset_layout LEFT JOIN headset_lens USING (document) WHERE document = ?1",
                [document],
                |row| {
                    Ok(HeadsetLayout {
                        projection: row.get(0)?,
                        packing: row.get(1)?,
                        swap_eyes: row.get(2)?,
                        lens_degrees: row.get(3)?,
                        convergence_degrees: row.get(4)?,
                        lens_model: row.get(5)?,
                    })
                },
            )
            .optional()
    }

    pub fn set_headset_layout(&self, document: &str, layout: Option<&HeadsetLayout>) -> Result<()> {
        if let Some(layout) = layout {
            if !layout.convergence_degrees.is_finite() {
                return Err(rusqlite::Error::InvalidParameterName(
                    "convergence_degrees must be finite".into(),
                ));
            }
            let transaction = self.0.unchecked_transaction()?;
            transaction.execute(
                "INSERT INTO headset_layout (document, projection, packing, swap_eyes, lens_degrees, convergence_degrees)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6) ON CONFLICT(document) DO UPDATE SET
                 projection = excluded.projection, packing = excluded.packing, swap_eyes = excluded.swap_eyes,
                 lens_degrees = excluded.lens_degrees, convergence_degrees = excluded.convergence_degrees",
                params![document, layout.projection, layout.packing, layout.swap_eyes, layout.lens_degrees, layout.convergence_degrees],
            )?;
            if let Some(model) = &layout.lens_model {
                let max_angle = match model.as_str() {
                    "rf52" => 190,
                    "mkx200" => 200,
                    _ => 220,
                };
                if layout.projection != "fisheye"
                    || layout.lens_degrees.is_none_or(|angle| angle > max_angle)
                {
                    return Err(rusqlite::Error::InvalidParameterName(
                        "Invalid angle for lens_model".into(),
                    ));
                }
                transaction.execute(
                    "INSERT INTO headset_lens (document, model) VALUES (?1, ?2)
                     ON CONFLICT(document) DO UPDATE SET model = excluded.model",
                    params![document, model],
                )?;
            } else {
                transaction.execute("DELETE FROM headset_lens WHERE document = ?1", [document])?;
            }
            transaction.commit()?;
        } else {
            self.0
                .execute("DELETE FROM headset_layout WHERE document = ?1", [document])?;
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reopens_a_saved_vertical_strip_alongside_cubemap_layouts() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("media.sqlite3");
        let db = MediaStore::open(&file).unwrap();
        let mut layout = HeadsetLayout {
            projection: "cubemap".into(),
            packing: "full-tab".into(),
            swap_eyes: true,
            lens_degrees: None,
            lens_model: None,
            convergence_degrees: 0.5,
        };
        db.set_headset_layout("movie", Some(&layout)).unwrap();
        layout.projection = "cubemap-1x6".into();
        db.set_headset_layout("strip", Some(&layout)).unwrap();
        drop(db);
        let reopened = MediaStore::open(&file).unwrap();
        assert_eq!(reopened.headset_layout("strip").unwrap(), Some(layout));
        assert_eq!(
            reopened
                .headset_layout("movie")
                .unwrap()
                .unwrap()
                .projection,
            "cubemap"
        );
    }

    #[test]
    fn reopens_independent_documents_and_preserves_a_valid_layout_on_failed_edits() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("media.sqlite3");
        let first = "content://one/document/video's%2FMovie.mkv";
        let second = "content://two/document/video's%2FMovie.mkv";
        let lens = HeadsetLayout {
            projection: "fisheye".into(),
            packing: "half-sbs".into(),
            swap_eyes: true,
            lens_degrees: Some(205),
            lens_model: Some("mkx22".into()),
            convergence_degrees: -1.5,
        };
        let mut cube = lens.clone();
        cube.projection = "cubemap".into();
        cube.lens_degrees = None;
        cube.lens_model = None;
        {
            let db = MediaStore::open(&file).unwrap();
            assert_eq!(db.headset_layout(first).unwrap(), None);
            db.set_headset_layout(first, Some(&lens)).unwrap();
            db.set_headset_layout(second, Some(&cube)).unwrap();
        }
        let db = MediaStore::open(&file).unwrap();
        let other = MediaStore::open(&file).unwrap();
        assert_eq!(db.headset_layout(first).unwrap().as_ref(), Some(&lens));
        for invalid in [
            HeadsetLayout {
                lens_model: Some("rf52".into()),
                ..lens.clone()
            },
            HeadsetLayout {
                lens_model: Some("unknown".into()),
                swap_eyes: false,
                ..lens.clone()
            },
            HeadsetLayout {
                projection: "unrecognized".into(),
                ..lens.clone()
            },
            HeadsetLayout {
                packing: "stereo".into(),
                ..lens.clone()
            },
            HeadsetLayout {
                lens_degrees: Some(221),
                ..lens.clone()
            },
            HeadsetLayout {
                convergence_degrees: 2.1,
                ..lens.clone()
            },
        ] {
            assert!(db.set_headset_layout(first, Some(&invalid)).is_err());
            assert_eq!(other.headset_layout(first).unwrap().as_ref(), Some(&lens));
        }
        db.set_headset_layout(first, Some(&cube)).unwrap();
        assert_eq!(other.headset_layout(first).unwrap().as_ref(), Some(&cube));
        other.set_headset_layout(first, None).unwrap();
        other.set_headset_layout(first, None).unwrap();
        assert_eq!(db.headset_layout(first).unwrap(), None);
        assert_eq!(db.headset_layout(second).unwrap(), Some(cube));
    }

    #[test]
    fn isolates_plugin_storage_and_keeps_latest_watch_progress_per_version() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("media.sqlite3");
        let db = MediaStore::open(&file).unwrap();
        db.0.execute(
            "INSERT INTO connection_slot (slot_id, plugin_id, server_id, server_name, device_id, playable, is_api_key_admin)
             VALUES ('slot-a', 'source-plugin-a', 'server', 'Server', 'device', 1, 0)",
            [],
        ).unwrap();
        db.plugin_storage_set("source-plugin-a", "slot-a", "token", "tok-a", 100)
            .unwrap();
        db.plugin_storage_set("source-plugin-a", "slot-b", "token", "tok-b", 100)
            .unwrap();
        db.plugin_storage_set(
            "source-plugin-b",
            "slot-a",
            "token",
            "tok-other-plugin",
            100,
        )
        .unwrap();
        assert_eq!(
            db.plugin_storage_get("source-plugin-a", "slot-a", "token")
                .unwrap()
                .as_deref(),
            Some("tok-a")
        );
        assert_eq!(
            db.plugin_storage_get("source-plugin-a", "slot-b", "token")
                .unwrap()
                .as_deref(),
            Some("tok-b")
        );
        let mut newer = WatchProgress {
            revision: 0,
            slot_id: "mm-1".into(),
            item_id: "movie-1".into(),
            media_source_id: "cut-a".into(),
            series_id: None,
            season_id: None,
            position_seconds: 42.5,
            duration_seconds: 120.0,
            played: false,
            updated_at: 200,
            synced: false,
        };
        newer.revision = db.upsert_watch_progress(&newer).unwrap().unwrap();
        // An older stale write must not overwrite the newer timestamp.
        let older = WatchProgress {
            position_seconds: 10.0,
            updated_at: 150,
            ..newer.clone()
        };
        assert!(db.upsert_watch_progress(&older).unwrap().is_none());
        // Same-timestamp synced replay must not overwrite local unsynced progress.
        let same_ts_synced = WatchProgress {
            position_seconds: 10.0,
            synced: true,
            ..newer.clone()
        };
        assert!(db.upsert_watch_progress(&same_ts_synced).unwrap().is_none());
        assert_eq!(
            db.watch_progress("mm-1", "movie-1", "cut-a").unwrap(),
            Some(newer.clone())
        );

        // Non-finite or negative progress must be rejected cleanly.
        assert!(
            db.upsert_watch_progress(&WatchProgress {
                position_seconds: f64::NAN,
                ..newer.clone()
            })
            .is_err()
        );
        assert!(
            db.upsert_watch_progress(&WatchProgress {
                duration_seconds: f64::INFINITY,
                ..newer.clone()
            })
            .is_err()
        );

        // Deleting a slot atomically cleans up connection, cache, progress and plugin_storage.
        let mut db = db;
        db.delete_connection_slot("slot-a").unwrap();
        assert_eq!(
            db.plugin_storage_get("source-plugin-a", "slot-a", "token")
                .unwrap(),
            None
        );
        assert_eq!(
            db.plugin_storage_get("source-plugin-a", "slot-b", "token")
                .unwrap()
                .as_deref(),
            Some("tok-b")
        );
        assert_eq!(
            db.plugin_storage_get("source-plugin-b", "slot-a", "token")
                .unwrap()
                .as_deref(),
            Some("tok-other-plugin")
        );
    }
}
