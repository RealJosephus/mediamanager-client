use rusqlite::{Connection, OptionalExtension, Result, TransactionBehavior, params};
use serde::{Deserialize, Serialize};
use std::path::Path;

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct HeadsetLayout {
    pub projection: String,
    pub packing: String,
    pub swap_eyes: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub lens_degrees: Option<u16>,
    pub convergence_degrees: f64,
}

pub struct MediaStore(Connection);

const INITIAL_SCHEMA: &str =
    include_str!("../../../../packages/sqlite-engine/schema/headset-layout.sql");
const VERTICAL_CUBEMAP: &str =
    include_str!("../../../../packages/sqlite-engine/schema/001-vertical-cubemap.sql");
const MULTI_SOURCE_STORE: &str =
    include_str!("../../../../packages/sqlite-engine/schema/002-multi-source-store.sql");

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct WatchProgress {
    pub slot_id: String,
    pub item_id: String,
    pub media_source_id: String,
    pub position_seconds: f64,
    pub duration_seconds: f64,
    pub played: bool,
    pub updated_at: i64,
    pub synced: bool,
}

impl MediaStore {
    pub fn open(path: &Path) -> Result<Self> {
        let mut connection = Connection::open(path)?;
        let version = |db: &Connection| {
            db.pragma_query_value(None, "user_version", |row| row.get::<_, i64>(0))
        };
        if version(&connection)? < 2 {
            let tx = connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
            if version(&tx)? < 1 {
                tx.execute_batch(INITIAL_SCHEMA)?;
                tx.execute_batch(VERTICAL_CUBEMAP)?;
            }
            if version(&tx)? < 2 {
                tx.execute_batch(MULTI_SOURCE_STORE)?;
            }
            tx.commit()?;
        }
        Ok(Self(connection))
    }

    pub fn plugin_storage_get(
        &self,
        plugin_id: &str,
        instance_slot_id: &str,
        key: &str,
    ) -> Result<Option<String>> {
        self.0
            .query_row(
                "SELECT value FROM plugin_storage WHERE plugin_id = ?1 AND instance_slot_id = ?2 AND storage_key = ?3",
                params![plugin_id, instance_slot_id, key],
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
        self.0.execute(
            "INSERT INTO plugin_storage (plugin_id, instance_slot_id, storage_key, value, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5)
             ON CONFLICT(plugin_id, instance_slot_id, storage_key) DO UPDATE SET
             value = excluded.value, updated_at = excluded.updated_at",
            params![plugin_id, instance_slot_id, key, value, updated_at],
        )?;
        Ok(())
    }

    pub fn upsert_watch_progress(&self, progress: &WatchProgress) -> Result<()> {
        self.0.execute(
            "INSERT INTO watch_progress (slot_id, item_id, media_source_id, position_seconds, duration_seconds, played, updated_at, synced)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)
             ON CONFLICT(slot_id, item_id, media_source_id) DO UPDATE SET
             position_seconds = CASE WHEN excluded.updated_at >= watch_progress.updated_at THEN excluded.position_seconds ELSE watch_progress.position_seconds END,
             duration_seconds = CASE WHEN excluded.updated_at >= watch_progress.updated_at THEN excluded.duration_seconds ELSE watch_progress.duration_seconds END,
             played = CASE WHEN excluded.updated_at >= watch_progress.updated_at THEN excluded.played ELSE watch_progress.played END,
             synced = CASE WHEN excluded.updated_at >= watch_progress.updated_at THEN excluded.synced ELSE watch_progress.synced END,
             updated_at = MAX(watch_progress.updated_at, excluded.updated_at)",
            params![
                progress.slot_id,
                progress.item_id,
                progress.media_source_id,
                progress.position_seconds,
                progress.duration_seconds,
                progress.played,
                progress.updated_at,
                progress.synced,
            ],
        )?;
        Ok(())
    }

    pub fn watch_progress(
        &self,
        slot_id: &str,
        item_id: &str,
        media_source_id: &str,
    ) -> Result<Option<WatchProgress>> {
        self.0
            .query_row(
                "SELECT slot_id, item_id, media_source_id, position_seconds, duration_seconds, played, updated_at, synced
                 FROM watch_progress WHERE slot_id = ?1 AND item_id = ?2 AND media_source_id = ?3",
                params![slot_id, item_id, media_source_id],
                |row| {
                    Ok(WatchProgress {
                        slot_id: row.get(0)?,
                        item_id: row.get(1)?,
                        media_source_id: row.get(2)?,
                        position_seconds: row.get(3)?,
                        duration_seconds: row.get(4)?,
                        played: row.get(5)?,
                        updated_at: row.get(6)?,
                        synced: row.get(7)?,
                    })
                },
            )
            .optional()
    }

    pub fn headset_layout(&self, document: &str) -> Result<Option<HeadsetLayout>> {
        self.0
            .query_row(
                "SELECT projection, packing, swap_eyes, lens_degrees, convergence_degrees
             FROM headset_layout WHERE document = ?1",
                [document],
                |row| {
                    Ok(HeadsetLayout {
                        projection: row.get(0)?,
                        packing: row.get(1)?,
                        swap_eyes: row.get(2)?,
                        lens_degrees: row.get(3)?,
                        convergence_degrees: row.get(4)?,
                    })
                },
            )
            .optional()
    }

    pub fn set_headset_layout(&self, document: &str, layout: Option<&HeadsetLayout>) -> Result<()> {
        if let Some(layout) = layout {
            self.0.execute(
                "INSERT INTO headset_layout (document, projection, packing, swap_eyes, lens_degrees, convergence_degrees)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6) ON CONFLICT(document) DO UPDATE SET
                 projection = excluded.projection, packing = excluded.packing, swap_eyes = excluded.swap_eyes,
                 lens_degrees = excluded.lens_degrees, convergence_degrees = excluded.convergence_degrees",
                params![document, layout.projection, layout.packing, layout.swap_eyes, layout.lens_degrees, layout.convergence_degrees],
            )?;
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
    fn upgrades_existing_layouts_and_reopens_a_saved_vertical_strip() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("media.sqlite3");
        let legacy = Connection::open(&file).unwrap();
        legacy.execute_batch(INITIAL_SCHEMA).unwrap();
        legacy
            .execute_batch(
                "INSERT INTO headset_layout VALUES ('movie', 'cubemap', 'full-tab', 1, NULL, 0.5)",
            )
            .unwrap();
        assert!(
            legacy
                .execute("UPDATE headset_layout SET projection = 'cubemap-1x6'", [])
                .is_err()
        );
        drop(legacy);
        let db = MediaStore::open(&file).unwrap();
        let mut layout = HeadsetLayout {
            projection: "cubemap".into(),
            packing: "full-tab".into(),
            swap_eyes: true,
            lens_degrees: None,
            convergence_degrees: 0.5,
        };
        assert_eq!(db.headset_layout("movie").unwrap().as_ref(), Some(&layout));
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
            convergence_degrees: -1.5,
        };
        let mut cube = lens.clone();
        cube.projection = "cubemap".into();
        cube.lens_degrees = None;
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
        db.plugin_storage_set("source-jellyfin", "slot-a", "token", "tok-a", 100)
            .unwrap();
        db.plugin_storage_set("source-jellyfin", "slot-b", "token", "tok-b", 100)
            .unwrap();
        assert_eq!(
            db.plugin_storage_get("source-jellyfin", "slot-a", "token")
                .unwrap()
                .as_deref(),
            Some("tok-a")
        );
        assert_eq!(
            db.plugin_storage_get("source-jellyfin", "slot-b", "token")
                .unwrap()
                .as_deref(),
            Some("tok-b")
        );

        let newer = WatchProgress {
            slot_id: "mm-1".into(),
            item_id: "movie-1".into(),
            media_source_id: "cut-a".into(),
            position_seconds: 42.5,
            duration_seconds: 120.0,
            played: false,
            updated_at: 200,
            synced: false,
        };
        db.upsert_watch_progress(&newer).unwrap();
        // An older stale write must not overwrite the newer timestamp.
        let older = WatchProgress {
            position_seconds: 10.0,
            updated_at: 150,
            ..newer.clone()
        };
        db.upsert_watch_progress(&older).unwrap();
        assert_eq!(
            db.watch_progress("mm-1", "movie-1", "cut-a").unwrap(),
            Some(newer)
        );
    }
}
