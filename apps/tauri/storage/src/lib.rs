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

impl MediaStore {
    pub fn open(path: &Path) -> Result<Self> {
        let mut connection = Connection::open(path)?;
        let version = |db: &Connection| {
            db.pragma_query_value(None, "user_version", |row| row.get::<_, i64>(0))
        };
        if version(&connection)? == 0 {
            let tx = connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
            if version(&tx)? == 0 {
                tx.execute_batch(INITIAL_SCHEMA)?;
                tx.execute_batch(VERTICAL_CUBEMAP)?;
            }
            tx.commit()?;
        }
        Ok(Self(connection))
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
}
