use super::{MediaStore, WatchProgress};
use rusqlite::{Error, ErrorCode, OptionalExtension, Transaction, TransactionBehavior, params};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::HashSet;
use std::fs::{self, File, OpenOptions};
use std::io::{self, Read, Write};
use std::path::{Path, PathBuf};

type Result<T> = std::result::Result<T, String>;
const MAX_BYTES: u64 = (1 << 53) - 1;

fn database(error: Error) -> String {
    if error.sqlite_error_code() == Some(ErrorCode::DiskFull) {
        "space"
    } else {
        "request"
    }
    .into()
}

fn disk(error: io::Error) -> String {
    match error.kind() {
        io::ErrorKind::StorageFull | io::ErrorKind::QuotaExceeded => "space",
        io::ErrorKind::NotFound | io::ErrorKind::UnexpectedEof => "missing",
        _ => "request",
    }
    .into()
}

#[derive(Clone, Debug, Deserialize, Eq, Hash, PartialEq, Serialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct DownloadKey {
    pub slot_id: String,
    pub item_id: String,
    pub version_id: String,
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Chapter {
    start: f64,
    title: String,
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Segment {
    #[serde(skip_serializing_if = "Option::is_none")]
    inferred_end: Option<bool>,
    kind: String,
    start: f64,
    end: f64,
    #[serde(skip_serializing_if = "Option::is_none")]
    label: Option<String>,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
enum SegmentAction {
    Never,
    Ask,
    Automatic,
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct PlaybackSettings {
    skip_back_seconds: f64,
    skip_forward_seconds: f64,
    #[serde(skip_serializing_if = "Option::is_none")]
    show_subtitles_on_skip_back: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    intro_skip: Option<SegmentAction>,
    #[serde(skip_serializing_if = "Option::is_none")]
    outro_skip: Option<SegmentAction>,
    #[serde(skip_serializing_if = "Option::is_none")]
    recap_skip: Option<SegmentAction>,
    #[serde(skip_serializing_if = "Option::is_none")]
    preview_skip: Option<SegmentAction>,
    #[serde(skip_serializing_if = "Option::is_none")]
    commercial_skip: Option<SegmentAction>,
}

// No slot in these references. Offline continuations always belong to the
// same account as the file being played.
#[derive(Deserialize, Serialize, PartialEq)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct DownloadFile {
    item_id: String,
    version_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    media_source_id: Option<String>,
}

impl DownloadFile {
    fn valid(&self) -> bool {
        !self.item_id.trim().is_empty()
            && !self.version_id.trim().is_empty()
            && self
                .media_source_id
                .as_ref()
                .is_none_or(|id| !id.trim().is_empty())
    }
}

#[derive(Deserialize, Serialize, PartialEq)]
#[serde(deny_unknown_fields)]
struct DownloadPart {
    root: DownloadFile,
    sequence: String,
    number: u32,
    count: u32,
    #[serde(skip_serializing_if = "Option::is_none")]
    next: Option<DownloadFile>,
}

impl DownloadPart {
    fn valid(&self, item: &DownloadItem) -> bool {
        let matches_root = if self.number == 1 {
            self.root.item_id == item.item_id
                && self.root.version_id == item.version_id
                && self.root.media_source_id == item.media_source_id
        } else {
            self.root.item_id != item.item_id
        };
        self.root.valid()
            && self.sequence.len() == 64
            && self.sequence.bytes().all(|c| c.is_ascii_hexdigit())
            && self.count > 1
            && (1..=self.count).contains(&self.number)
            && matches_root
            && (self.number < self.count) == self.next.is_some()
            && self.next.as_ref().is_none_or(|next| {
                next.valid() && next.item_id != item.item_id && next.item_id != self.root.item_id
            })
    }
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct ProviderIds {
    #[serde(skip_serializing_if = "Option::is_none")]
    tmdb: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    imdb: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    tvdb: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    musicbrainz: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    anilist: Option<String>,
}

// Only the selected edition and its playback metadata cross the persistence boundary.
// Source credentials, URLs, image tags, preview templates and file paths are not part of this type.
#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct DownloadItem {
    slot_id: String,
    item_id: String,
    version_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    media_source_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    part: Option<DownloadPart>,
    pub title: String,
    edition: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    extension: Option<String>,
    #[serde(rename = "type")]
    media_type: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    series_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    season_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    provider_ids: Option<ProviderIds>,
    duration: f64,
    pub position: f64,
    #[serde(skip_serializing_if = "Option::is_none")]
    spoiler_hidden: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    playback_settings: Option<PlaybackSettings>,
    chapters: Vec<Chapter>,
    #[serde(default)]
    segments: Vec<Segment>,
}

#[derive(Deserialize)]
#[serde(untagged)]
pub enum DownloadIntent {
    Save(Box<DownloadItem>),
    Resume(String),
}

pub enum InterruptDownload {
    Pause,
    Remove,
}

impl DownloadItem {
    fn valid(&self, key: &DownloadKey) -> bool {
        self.slot_id == key.slot_id
            && self.item_id == key.item_id
            && self.version_id == key.version_id
            && self.part.as_ref().is_none_or(|part| part.valid(self))
            && !self.item_id.is_empty()
            && !self.version_id.is_empty()
            && self
                .media_source_id
                .as_ref()
                .is_none_or(|id| !id.trim().is_empty())
            && !self.title.trim().is_empty()
            && self.title.len() <= 8192
            && matches!(self.media_type.as_str(), "movie" | "episode")
            && self.position >= 0.
            && self.duration >= 0.
            && self.chapters.iter().all(|chapter| chapter.start >= 0.)
            && self.segments.iter().all(|segment| {
                segment.start >= 0.
                    && segment.start < segment.end
                    && matches!(
                        segment.kind.as_str(),
                        "intro" | "outro" | "recap" | "preview" | "commercial"
                    )
            })
    }
}

#[derive(Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
enum Phase {
    Partial,
    Stored,
    Ready,
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Manifest {
    item: DownloadItem,
    file: String,
    generation: String,
    owner: Option<String>,
    phase: Phase,
    bytes: u64,
    total: Option<u64>,
    validator: Option<String>,
    modified: Option<String>,
    error: Option<String>,
}

impl Manifest {
    fn revision(&self) -> String {
        let state = if self.phase == Phase::Ready {
            "ready"
        } else {
            "transfer"
        };
        format!("{}:{}:{state}", self.file, self.generation)
    }
}

fn valid_name(value: &str) -> bool {
    value.len() == 32 && value.bytes().all(|byte| byte.is_ascii_hexdigit())
}

fn regular(path: &Path) -> bool {
    fs::symlink_metadata(path).is_ok_and(|info| info.is_file())
}

// A transient filesystem error does not invalidate a durable checkpoint.
fn media_size(path: &Path) -> Result<Option<u64>> {
    match fs::symlink_metadata(path) {
        Ok(info) => Ok(info.is_file().then_some(info.len())),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(disk(error)),
    }
}

fn file_matches(path: &Path, bytes: u64) -> Result<bool> {
    Ok(bytes > 0 && media_size(path)? == Some(bytes))
}

// A process can exit between any two checkpoints. A kernel lock distinguishes a live
// owner from an interrupted one even when two app instances share the same database.
struct Lease {
    owner: String,
    path: PathBuf,
    lock: File,
}

impl Lease {
    fn acquire(root: &Path, owner: String) -> Result<Self> {
        let path = root.join(format!("{owner}.lease"));
        let lock = File::create_new(&path).map_err(disk)?;
        lock.try_lock().map_err(|_| "request")?;
        Ok(Self { owner, path, lock })
    }
    fn running(root: &Path, owner: &str) -> bool {
        let path = root.join(format!("{owner}.lease"));
        if !regular(&path) {
            return false;
        }
        OpenOptions::new()
            .read(true)
            .write(true)
            .open(path)
            .is_ok_and(|f| f.try_lock().is_err())
    }
}
impl Drop for Lease {
    fn drop(&mut self) {
        let _ = self.lock.unlock();
        let _ = fs::remove_file(&self.path);
    }
}

pub struct Transfer {
    pub key: DownloadKey,
    pub plugin_id: String,
    pub base: String,
    pub bytes: u64,
    pub total: Option<u64>,
    pub validator: Option<String>,
    pub modified: Option<String>,
    pub stored: bool,
    lease: Lease,
}

impl Transfer {
    pub fn owner(&self) -> &str {
        &self.lease.owner
    }
}

impl MediaStore {
    fn download_root(&self) -> Result<PathBuf> {
        let directory = self
            .0
            .path()
            .and_then(|path| Path::new(path).parent())
            .ok_or("space")?
            .join("offline-media");
        fs::create_dir_all(&directory).map_err(disk)?;
        if !fs::symlink_metadata(&directory).map_err(disk)?.is_dir() {
            return Err("space".into());
        }
        Ok(directory)
    }

    fn file_id(&self) -> Result<String> {
        self.0
            .query_row("SELECT lower(hex(randomblob(16)))", [], |row| row.get(0))
            .map_err(database)
    }

    pub fn downloads_available(&self) -> Result<()> {
        let root = self.download_root()?;
        let _probe = Lease::acquire(&root, self.file_id()?)?;
        Ok(())
    }

    fn download_account(&self, slot: &str) -> Result<(String, String)> {
        self.0.query_row("SELECT plugin_id,address FROM connection_slot s WHERE slot_id=?1
          AND enabled=1 AND playable=1 AND is_api_key_admin=0 AND length(user_id)>0 AND length(address)>0
          AND EXISTS (SELECT 1 FROM json_each(s.capabilities_json) WHERE value='offlineDownload')
          AND NOT EXISTS (SELECT 1 FROM source_plugin_preference p WHERE p.plugin_id=s.plugin_id AND p.enabled=0)",
          [slot], |row| Ok((row.get(0)?, row.get(1)?))).optional().map_err(database)?.ok_or("forbidden".into())
    }

    fn manifest(&self, key: &DownloadKey) -> Result<Option<Manifest>> {
        let raw: Option<String> = self.0.query_row(
            "SELECT manifest FROM offline_download WHERE slot_id=?1 AND item_id=?2 AND version_id=?3",
            params![key.slot_id,key.item_id,key.version_id], |row| row.get(0)).optional().map_err(database)?;
        let Some(raw) = raw else {
            return Ok(None);
        };
        let row: Manifest = serde_json::from_str(&raw).map_err(|_| "response")?;
        if !valid_name(&row.file)
            || !valid_name(&row.generation)
            || row.owner.as_ref().is_some_and(|id| !valid_name(id))
            || !row.item.valid(key)
            || row.bytes > MAX_BYTES
            || row
                .total
                .is_some_and(|total| total < row.bytes || total > MAX_BYTES)
            || row.phase != Phase::Partial && row.total != Some(row.bytes)
        {
            return Err("response".into());
        }
        Ok(Some(row))
    }

    fn save_download(&self, record: &Manifest) -> Result<()> {
        let item = &record.item;
        let raw = serde_json::to_string(record).map_err(|_| "response")?;
        self.0.execute("INSERT INTO offline_download(slot_id,item_id,version_id,manifest) VALUES(?1,?2,?3,?4)
          ON CONFLICT(slot_id,item_id,version_id) DO UPDATE SET manifest=excluded.manifest",
          params![item.slot_id, item.item_id, item.version_id, raw]).map_err(database)?;
        Ok(())
    }

    fn download_transaction(&self) -> Result<Transaction<'_>> {
        Transaction::new_unchecked(&self.0, TransactionBehavior::Immediate).map_err(database)
    }

    pub fn list_downloads(&self, slot: &str) -> Result<Value> {
        let root = self.download_root()?;
        let transaction = self.download_transaction()?;
        self.download_account(slot)?;
        let keys = self
            .0
            .prepare("SELECT item_id,version_id FROM offline_download WHERE slot_id=?1")
            .map_err(database)?
            .query_map([slot], |row| {
                Ok(DownloadKey {
                    slot_id: slot.to_owned(),
                    item_id: row.get(0)?,
                    version_id: row.get(1)?,
                })
            })
            .map_err(database)?
            .collect::<rusqlite::Result<Vec<_>>>()
            .map_err(database)?;
        let mut list = Vec::new();
        for key in keys {
            let Some(mut row) = self.manifest(&key)? else {
                continue;
            };
            let running = row
                .owner
                .as_ref()
                .is_some_and(|owner| Lease::running(&root, owner));
            if !running
                && row.bytes > 0
                && media_size(&root.join(&row.file))?.is_none_or(|size| {
                    size < row.bytes || size > row.bytes && row.phase != Phase::Partial
                })
            {
                row.phase = Phase::Partial;
                row.error = Some("missing".into());
                row.owner = None;
                row.bytes = 0;
                row.validator = None;
                row.modified = None;
                self.save_download(&row)?;
            }
            let state = if row.phase == Phase::Ready {
                "ready"
            } else if running && row.phase == Phase::Stored {
                "preparing"
            } else if running {
                "downloading"
            } else if row.error.is_some() {
                "failed"
            } else {
                "paused"
            };
            list.push(
                json!({ "item":row.item, "state":state, "bytes":row.bytes, "total":row.total,
                "error":row.error, "revision":row.revision() }),
            );
        }
        transaction.commit().map_err(database)?;
        Ok(Value::Array(list))
    }

    /// Resolve the original from the displayed copy before requesting any
    /// credentials. The later claim rechecks the revision after negotiation.
    pub fn resume_download_source(&self, key: &DownloadKey, expected: &str) -> Result<String> {
        let transaction = self.download_transaction()?;
        self.download_account(&key.slot_id)?;
        let row = self
            .manifest(key)?
            .filter(|row| row.revision() == expected)
            .ok_or("download-changed")?;
        transaction.commit().map_err(database)?;
        Ok(row.item.media_source_id.unwrap_or(row.item.version_id))
    }

    pub fn claim_download(
        &self,
        key: DownloadKey,
        intent: DownloadIntent,
    ) -> Result<Option<Transfer>> {
        let root = self.download_root()?;
        let transaction = self.download_transaction()?;
        let (plugin_id, base) = self.download_account(&key.slot_id)?;
        if matches!(&intent, DownloadIntent::Save(item) if !item.valid(&key)) {
            return Err("response".into());
        }
        let mut record = match (self.manifest(&key)?, intent) {
            (Some(row), DownloadIntent::Save(selected)) => {
                if row.item.part != selected.part
                    || row.item.media_source_id != selected.media_source_id
                {
                    return Err("parts".into());
                }
                return Ok(None);
            }
            (Some(row), DownloadIntent::Resume(expected)) if expected == row.revision() => row,
            (_, DownloadIntent::Resume(_)) => return Err("download-changed".into()),
            (None, DownloadIntent::Save(item)) => {
                let (root_id, root_version, sequence) = match &item.part {
                    Some(part) => (
                        &part.root.item_id,
                        &part.root.version_id,
                        Some(&part.sequence),
                    ),
                    None => (&key.item_id, &key.version_id, None),
                };
                let conflict: bool = transaction
                    .query_row(
                        "SELECT EXISTS(SELECT 1 FROM offline_edition
                     WHERE slot_id=?1 AND root_id=?2 AND root_version=?3 AND sequence IS NOT ?4)",
                        params![key.slot_id, root_id, root_version, sequence],
                        |row| row.get(0),
                    )
                    .map_err(database)?;
                if conflict {
                    return Err("parts".into());
                }
                Manifest {
                    item: *item,
                    file: self.file_id()?,
                    generation: String::new(),
                    phase: Phase::Partial,
                    bytes: 0,
                    total: None,
                    owner: None,
                    validator: None,
                    modified: None,
                    error: None,
                }
            }
        };
        let path = root.join(&record.file);
        if record
            .owner
            .as_ref()
            .is_some_and(|owner| Lease::running(&root, owner))
            || record.phase == Phase::Ready && file_matches(&path, record.bytes)?
        {
            return Ok(None);
        }
        let lease = Lease::acquire(&root, self.file_id()?)?;
        if record.bytes > 0
            && record.phase == Phase::Partial
            && media_size(&path)?.is_some_and(|size| size > record.bytes)
        {
            // The process may have died after syncing the file but before SQLite committed.
            OpenOptions::new()
                .write(true)
                .open(&path)
                .map_err(disk)?
                .set_len(record.bytes)
                .map_err(disk)?;
        }
        if !file_matches(&path, record.bytes)? || record.error.as_deref() == Some("missing") {
            record.bytes = 0;
            record.total = None;
            record.validator = None;
            record.modified = None;
            record.phase = Phase::Partial;
        }
        record.generation.clone_from(&lease.owner);
        record.owner = Some(lease.owner.clone());
        record.error = None;
        self.save_download(&record)?;
        transaction.commit().map_err(database)?;
        Ok(Some(Transfer {
            key,
            plugin_id,
            base,
            lease,
            bytes: record.bytes,
            total: record.total,
            validator: record.validator,
            modified: record.modified,
            stored: record.phase == Phase::Stored,
        }))
    }

    fn checkpoint(
        &self,
        task: &Transfer,
        change: impl FnOnce(&mut Manifest, &Path) -> Result<()>,
    ) -> Result<()> {
        let transaction = self.download_transaction()?;
        let (plugin_id, base) = self.download_account(&task.key.slot_id)?;
        let mut row = self.manifest(&task.key)?.ok_or("paused")?;
        if row.owner.as_deref() != Some(task.owner())
            || plugin_id != task.plugin_id
            || base != task.base
        {
            return Err("paused".into());
        }
        let path = self.download_root()?.join(&row.file);
        change(&mut row, &path)?;
        self.save_download(&row)?;
        transaction.commit().map_err(database)
    }

    pub fn begin_response(
        &self,
        task: &Transfer,
        append: bool,
        total: Option<u64>,
        validator: Option<String>,
    ) -> Result<()> {
        self.checkpoint(task, |row, path| {
            if row.phase != Phase::Partial
                || total.is_some_and(|value| value == 0 || value > MAX_BYTES)
            {
                return Err("response".into());
            }
            if append {
                if row.validator.is_none()
                    || validator != row.validator
                    || row.bytes != task.bytes
                    || !file_matches(path, row.bytes)?
                    || row.total.is_some() && row.total != total
                    || total.is_none_or(|len| len <= row.bytes)
                {
                    return Err("response".into());
                }
            } else {
                if media_size(path)?.is_some() {
                    fs::remove_file(path).map_err(disk)?;
                }
                File::create_new(path).map_err(disk)?;
                row.bytes = 0;
                row.modified = None;
            }
            row.validator = validator;
            row.total = total;
            Ok(())
        })
    }

    pub fn append_download(
        &self,
        task: &Transfer,
        data: &[u8],
        modified: Option<&str>,
    ) -> Result<()> {
        self.checkpoint(task, |row, path| {
            if row.modified.is_some() && row.modified.as_deref() != modified {
                return Err("response".into());
            }
            row.modified = modified.map(str::to_owned);
            let size = row.bytes.checked_add(data.len() as u64).ok_or("response")?;
            if row.phase != Phase::Partial || size > row.total.unwrap_or(MAX_BYTES) {
                return Err("response".into());
            }
            if media_size(path)? != Some(row.bytes) {
                return Err("missing".into());
            }
            let mut file = OpenOptions::new().append(true).open(path).map_err(disk)?;
            if file.metadata().map_err(disk)?.len() != row.bytes {
                return Err("missing".into());
            }
            if let Err(error) = file.write_all(data).and_then(|_| file.sync_data()) {
                let _ = file.set_len(row.bytes);
                return Err(disk(error));
            }
            row.bytes = size;
            Ok(())
        })
    }

    pub fn store_download(&self, task: &Transfer) -> Result<()> {
        self.checkpoint(task, |row, path| {
            if row.phase != Phase::Partial
                || row.bytes == 0
                || row.total.unwrap_or(row.bytes) != row.bytes
            {
                return Err("response".into());
            }
            if !file_matches(path, row.bytes)? {
                return Err("missing".into());
            }
            row.total = Some(row.bytes);
            row.phase = Phase::Stored;
            Ok(())
        })
    }

    pub fn prepare_download(&self, task: &Transfer) -> Result<()> {
        self.checkpoint(task, |row, path| {
            // Native decoders ship in the application. Check the persisted file is readable and seekable.
            if row.phase != Phase::Stored || !file_matches(path, row.bytes)? {
                return Err("missing".into());
            }
            let mut file = File::open(path).map_err(disk)?;
            use std::io::{Seek, SeekFrom};
            file.seek(SeekFrom::End(-1)).map_err(disk)?;
            file.read_exact(&mut [0]).map_err(disk)?;
            row.phase = Phase::Ready;
            row.owner = None;
            Ok(())
        })
    }

    pub fn fail_download(&self, task: &Transfer, reason: &str) -> Result<()> {
        self.checkpoint(task, |row, _| {
            row.error = Some(
                match reason {
                    "decoder" | "response" | "forbidden" | "space" | "missing" => reason,
                    _ => "request",
                }
                .to_owned(),
            );
            row.owner = None;
            Ok(())
        })
    }

    pub fn pause_downloads(&self, slot: &str) -> Result<()> {
        // An authorization change can race a response already handed to a
        // blocking database task. Revoke checkpoint ownership in SQLite too.
        self.0
            .execute(
                "UPDATE offline_download SET manifest=json_set(manifest,'$.owner',NULL)
                 WHERE slot_id=?1 AND json_type(manifest,'$.owner')='text'",
                [slot],
            )
            .map_err(database)?;
        Ok(())
    }

    pub fn interrupt_download(
        &self,
        key: &DownloadKey,
        expected: &str,
        action: InterruptDownload,
    ) -> Result<Option<String>> {
        let transaction = self.download_transaction()?;
        self.download_account(&key.slot_id)?;
        let Some(mut row) = self.manifest(key)? else {
            return Ok(None);
        };
        if expected != row.revision() {
            return Err("download-changed".into());
        }
        let owner = row.owner.take();
        if matches!(action, InterruptDownload::Remove) {
            self.0.execute("DELETE FROM offline_download WHERE slot_id=?1 AND item_id=?2 AND version_id=?3",
                params![key.slot_id,key.item_id,key.version_id]).map_err(database)?;
            match fs::remove_file(self.download_root()?.join(&row.file)) {
                Ok(()) => {}
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
                Err(error) => return Err(disk(error)),
            }
        } else if owner.is_some() {
            self.save_download(&row)?;
        }
        transaction.commit().map_err(database)?;
        Ok(owner)
    }

    fn open_download(&self, key: &DownloadKey) -> Result<(PathBuf, DownloadItem, String)> {
        self.download_account(&key.slot_id)?;
        let row = self.manifest(key)?.ok_or("missing")?;
        let path = self.download_root()?.join(&row.file);
        if row.phase != Phase::Ready || !file_matches(&path, row.bytes)? {
            return Err("missing".into());
        }
        let revision = row.revision();
        let mut item = row.item;
        if let Some(record) = self
            .watch_progress(
                &key.slot_id,
                &key.item_id,
                item.media_source_id.as_ref().unwrap_or(&key.version_id),
            )
            .map_err(database)?
        {
            item.position = if record.played && record.position_seconds >= record.duration_seconds {
                0.
            } else {
                record.position_seconds
            };
        }
        Ok((path, item, revision))
    }

    pub fn review_download(&self, key: &DownloadKey, expected: Option<&str>) -> Result<Value> {
        let (_, item, revision) = self.open_download(key)?;
        if expected.is_some_and(|value| value != revision) {
            return Err("download-changed".into());
        }
        let mut data = serde_json::to_value(item).map_err(|_| "response")?;
        data["playbackRevision"] = json!(revision);
        Ok(data)
    }

    pub fn play_download(
        &self,
        key: &DownloadKey,
        expected: &str,
    ) -> Result<(PathBuf, DownloadItem)> {
        let (file, item, revision) = self.open_download(key)?;
        if revision != expected {
            return Err("download-changed".into());
        }
        Ok((file, item))
    }

    pub fn save_download_position(
        &self,
        key: &DownloadKey,
        expected: &str,
        position: f64,
        duration: f64,
        ended: bool,
        now: i64,
    ) -> Result<Value> {
        let transaction = self.download_transaction()?;
        let (_, item) = self.play_download(key, expected)?;
        let stream = item.media_source_id.unwrap_or(item.version_id);
        let revision = self
            .upsert_watch_progress(&WatchProgress {
                revision: 0,
                slot_id: key.slot_id.clone(),
                item_id: key.item_id.clone(),
                media_source_id: stream.clone(),
                series_id: item.series_id,
                season_id: item.season_id,
                position_seconds: if ended { duration } else { position },
                duration_seconds: duration,
                played: ended,
                synced: false,
                updated_at: now,
            })
            .map_err(database)?;
        transaction.commit().map_err(database)?;
        let Some(revision) = revision else {
            return Ok(Value::Null);
        };
        Ok(json!({
            "itemId": key.item_id, "mediaSourceId": stream, "type": item.media_type,
            "providerIds": item.provider_ids, "updatedAt": now, "revision":revision
        }))
    }

    pub(super) fn clean_downloads(&self) -> Result<()> {
        let Ok(root) = self.download_root() else {
            return Ok(());
        };
        let transaction = self.download_transaction()?;
        let keep = self.0.prepare("SELECT json_extract(manifest,'$.file') FROM offline_download WHERE json_valid(manifest)")
            .map_err(database)?.query_map([], |row| row.get::<_,Option<String>>(0)).map_err(database)?
            .collect::<rusqlite::Result<HashSet<_>>>().map_err(database)?;
        for entry in fs::read_dir(&root).map_err(disk)?.flatten() {
            let Some(name) = entry.file_name().to_str().map(str::to_owned) else {
                continue;
            };
            let orphan = if let Some(owner) = name.strip_suffix(".lease") {
                valid_name(owner) && !Lease::running(&root, owner)
            } else {
                valid_name(&name) && !keep.contains(&Some(name))
            };
            if orphan && regular(&entry.path()) {
                let _ = fs::remove_file(entry.path());
            }
        }
        transaction.commit().map_err(database)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn fixture() -> (tempfile::TempDir, MediaStore, DownloadKey) {
        let dir = tempfile::tempdir().unwrap();
        let db = MediaStore::open(&dir.path().join("library.sqlite3")).unwrap();
        for (slot, user) in [("a", "first"), ("b", "second")] {
            db.0.execute("INSERT INTO connection_slot
                (slot_id,plugin_id,server_id,server_name,address,user_id,device_id,capabilities_json,playable,is_api_key_admin)
                VALUES(?1,'source','server','Server','https://fixture.invalid',?2,'device','[\"offlineDownload\"]',1,0)",
                params![slot,user]).unwrap();
        }
        let key = DownloadKey {
            slot_id: "a".into(),
            item_id: "movie".into(),
            version_id: "edition".into(),
        };
        (dir, db, key)
    }
    fn item(key: &DownloadKey) -> DownloadItem {
        serde_json::from_value(json!({
            "title":"Movie", "edition":"Ed.", "slotId":key.slot_id, "itemId":key.item_id, "versionId":key.version_id,
            "type":"movie", "duration":50.0, "position":0.0, "chapters":[{"start":0,"title":"Start"}],
            "segments":[{"kind":"intro","start":1,"end":10}], "providerIds":{"tmdb":"221"}
        })).unwrap()
    }
    #[test]
    fn offline_parts_keep_file_and_stream_keys_in_the_current_account() {
        let (_dir, _db, key) = fixture();
        let mut value = serde_json::to_value(item(&key)).unwrap();
        value["part"] = json!({
            "root": { "itemId": key.item_id, "versionId": key.version_id },
            "sequence": "a".repeat(64),
            "number": 1, "count": 2,
            "next": { "itemId": "tail", "versionId": "file", "mediaSourceId": "stream" }
        });
        let valid = |data: &serde_json::Value| {
            serde_json::from_value::<DownloadItem>(data.clone()).is_ok_and(|row| row.valid(&key))
        };
        assert!(valid(&value));
        for (field, invalid) in [
            ("sequence", json!("a")),
            ("sequence", json!("x".repeat(64))),
            ("count", json!(1)),
            ("number", json!(2)),
            ("next", serde_json::Value::Null),
            ("next", value["part"]["root"].clone()),
            ("root", value["part"]["next"].clone()),
        ] {
            let mut changed = value.clone();
            changed["part"][field] = invalid;
            assert!(!valid(&changed));
        }
        value["part"]["next"]["slotId"] = json!("another-account");
        assert!(!valid(&value));
    }

    #[test]
    fn a_retained_tail_checks_the_order_while_claiming_a_missing_head() {
        let (_dir, db, key) = fixture();
        let tail = DownloadKey {
            item_id: "tail".into(),
            ..key.clone()
        };
        let file = |key: &DownloadKey| DownloadFile {
            item_id: key.item_id.clone(),
            version_id: key.version_id.clone(),
            media_source_id: None,
        };
        let save = |target: &DownloadKey, sequence: &str, number| {
            let mut selected = item(target);
            selected.part = Some(DownloadPart {
                root: file(&key),
                sequence: sequence.repeat(64),
                number,
                count: 2,
                next: (number == 1).then(|| file(&tail)),
            });
            db.claim_download(target.clone(), DownloadIntent::Save(Box::new(selected)))
        };
        let _retained = save(&tail, "a", 2).unwrap().unwrap();
        assert!(matches!(save(&key, "b", 1), Err(e) if e == "parts"));
        assert!(
            matches!(db.claim_download(key.clone(), DownloadIntent::Save(Box::new(item(&key)))), Err(e) if e == "parts")
        );
        assert!(save(&key, "a", 1).unwrap().is_some());
    }

    fn start(db: &MediaStore, key: &DownloadKey) -> Transfer {
        db.claim_download(key.clone(), DownloadIntent::Save(Box::new(item(key))))
            .unwrap()
            .unwrap()
    }

    fn resume(db: &MediaStore, key: &DownloadKey) -> Transfer {
        let row = db.manifest(key).unwrap().unwrap();
        let revision = row.revision();
        assert_eq!(
            db.resume_download_source(key, &revision).unwrap(),
            row.item.media_source_id.unwrap_or(row.item.version_id)
        );
        db.claim_download(key.clone(), DownloadIntent::Resume(revision))
            .unwrap()
            .unwrap()
    }

    #[test]
    fn interrupted_files_preserve_only_the_durable_prefix() {
        let (_dir, db, key) = fixture();
        let task = start(&db, &key);
        db.begin_response(&task, false, Some(8), Some("\"tag\"".into()))
            .unwrap();
        db.append_download(&task, b"abcd", None).unwrap();
        let file = db
            .download_root()
            .unwrap()
            .join(db.manifest(&key).unwrap().unwrap().file);
        drop(task);
        fs::write(&file, b"abcdef").unwrap();
        let paused = db.list_downloads("a").unwrap();
        assert_eq!(paused[0]["state"], "paused");
        assert_eq!(paused[0]["bytes"], 4);
        let previous = paused[0]["revision"].as_str().unwrap();
        let save = serde_json::from_value(serde_json::to_value(item(&key)).unwrap()).unwrap();
        assert!(db.claim_download(key.clone(), save).unwrap().is_none());
        let retry = serde_json::from_value(json!(previous)).unwrap();
        let resumed = db.claim_download(key.clone(), retry).unwrap().unwrap();
        assert_eq!(resumed.bytes, 4);
        assert_eq!(fs::read(&file).unwrap(), b"abcd");
        for action in [InterruptDownload::Pause, InterruptDownload::Remove] {
            assert_eq!(
                db.interrupt_download(&key, previous, action),
                Err("download-changed".into())
            );
        }
        assert!(
            matches!(db.claim_download(key.clone(), DownloadIntent::Resume(previous.into())),
            Err(message) if message == "download-changed")
        );
        assert_eq!(db.list_downloads("a").unwrap()[0]["state"], "downloading");
        drop(resumed);
        fs::write(&file, b"ab").unwrap();
        let failed = db.list_downloads("a").unwrap();
        assert_eq!(failed[0]["error"], "missing");
        assert_eq!(failed[0]["bytes"], 0);
        let retry = resume(&db, &key);
        assert_eq!(retry.bytes, 0);
        assert!(retry.validator.is_none());
        assert!(media_size(Path::new("invalid\0name")).is_err());
    }

    #[test]
    fn a_late_modification_date_is_bound_to_the_durable_prefix() {
        let (dir, db, key) = fixture();
        let tag = Some("\"tag\"".to_owned());
        let date = Some("Sun, 06 Nov 1994 08:49:37 GMT");
        let task = start(&db, &key);
        db.begin_response(&task, false, Some(8), tag.clone())
            .unwrap();
        db.append_download(&task, b"ab", None).unwrap();
        db.append_download(&task, b"cd", date).unwrap();
        drop(task);
        drop(db);
        let db = MediaStore::open(&dir.path().join("library.sqlite3")).unwrap();
        let next = resume(&db, &key);
        assert_eq!(next.bytes, 4);
        assert_eq!(next.modified.as_deref(), date);
        db.begin_response(&next, true, Some(8), tag.clone())
            .unwrap();
        for invalid in [None, Some("Sun, 06 Nov 1994 08:49:38 GMT")] {
            assert!(db.append_download(&next, b"bad", invalid).is_err());
        }
        db.append_download(&next, b"e", date).unwrap();
        assert_eq!(db.manifest(&key).unwrap().unwrap().bytes, 5);
        db.begin_response(&next, false, Some(3), tag).unwrap();
        db.append_download(&next, b"new", None).unwrap();
        let saved = db.manifest(&key).unwrap().unwrap();
        assert_eq!(saved.bytes, 3);
        assert_eq!(saved.modified, None);
        assert_eq!(
            fs::read(db.download_root().unwrap().join(saved.file)).unwrap(),
            b"new"
        );
    }

    #[test]
    fn only_a_current_owner_can_publish_or_resume_a_download() {
        let (dir, db, key) = fixture();
        db.downloads_available().unwrap();
        let mut original = item(&key);
        original.media_source_id = Some("stream".into());
        let task = db
            .claim_download(key.clone(), DownloadIntent::Save(Box::new(original)))
            .unwrap()
            .unwrap();
        let tag = Some("\"tag\"".to_owned());
        db.begin_response(&task, false, Some(8), tag.clone())
            .unwrap();
        db.append_download(&task, b"abcd", None).unwrap();
        assert_eq!(db.list_downloads("a").unwrap()[0]["state"], "downloading");
        assert!(db.open_download(&key).is_err());
        assert!(db.store_download(&task).is_err());
        let active = db.manifest(&key).unwrap().unwrap().revision();
        assert!(
            db.claim_download(key.clone(), DownloadIntent::Resume(active.clone()))
                .unwrap()
                .is_none()
        );
        let again = MediaStore::open(&dir.path().join("library.sqlite3")).unwrap();
        assert!(
            again
                .claim_download(key.clone(), DownloadIntent::Resume(active.clone()))
                .unwrap()
                .is_none()
        );
        assert_eq!(
            again
                .interrupt_download(&key, &active, InterruptDownload::Pause)
                .unwrap()
                .as_deref(),
            Some(task.owner())
        );
        assert_eq!(db.list_downloads("a").unwrap()[0]["state"], "paused");
        assert_eq!(
            again.resume_download_source(&key, &active).unwrap(),
            "stream"
        );
        let second = resume(&db, &key);
        assert_eq!(second.bytes, 4);
        assert_eq!(
            again.resume_download_source(&key, &active).unwrap_err(),
            "download-changed"
        );
        assert!(matches!(
            again.claim_download(key.clone(), DownloadIntent::Resume(active)),
            Err(error) if error == "download-changed"
        ));
        assert!(db.append_download(&task, b"late", None).is_err());
        assert!(
            db.begin_response(&second, true, Some(8), Some("\"other\"".to_owned()))
                .is_err()
        );
        db.begin_response(&second, true, Some(8), tag).unwrap();
        assert!(db.append_download(&second, b"efghi", None).is_err());
        db.append_download(&second, b"efgh", None).unwrap();
        db.store_download(&second).unwrap();
        assert_eq!(again.list_downloads("a").unwrap()[0]["state"], "preparing");
        let preparing = again.list_downloads("a").unwrap();
        let pending = preparing[0]["revision"].as_str().unwrap();
        db.interrupt_download(&key, pending, InterruptDownload::Pause)
            .unwrap();
        assert!(db.prepare_download(&second).is_err());
        let third = resume(&db, &key);
        assert!(third.stored);
        db.prepare_download(&third).unwrap();
        assert!(
            db.interrupt_download(&key, pending, InterruptDownload::Remove)
                .is_err()
        );
        assert_eq!(db.list_downloads("a").unwrap()[0]["state"], "ready");
        let opened = db.review_download(&key, None).unwrap();
        let revision = opened["playbackRevision"].as_str().unwrap();
        let saved = db
            .save_download_position(&key, revision, 17., 50., false, 1000)
            .unwrap();
        assert_eq!(
            saved,
            json!({
                "itemId": "movie", "mediaSourceId": "stream", "type": "movie",
                "providerIds": { "tmdb": "221" }, "updatedAt": 1000, "revision":1
            })
        );
        let (file, data) = again.play_download(&key, revision).unwrap();
        assert_eq!(data.position, 17.);
        assert_eq!(data.media_source_id.as_deref(), Some("stream"));
        assert!(
            again
                .watch_progress("a", "movie", "edition")
                .unwrap()
                .is_none()
        );
        assert_eq!(
            again
                .watch_progress("a", "movie", "stream")
                .unwrap()
                .unwrap()
                .position_seconds,
            17.
        );
        assert_eq!(data.segments[0].kind, "intro");
        assert_eq!(fs::read(&file).unwrap(), b"abcdefgh");
        db.save_download_position(&key, revision, 48., 50., true, 1100)
            .unwrap();
        assert_eq!(db.open_download(&key).unwrap().1.position, 0.);
        fs::remove_file(file).unwrap();
        assert!(db.open_download(&key).is_err());
        let missing = db.list_downloads("a").unwrap();
        assert_eq!(missing[0]["error"], "missing");
        assert_eq!(missing[0]["bytes"], 0);
        let fourth = resume(&db, &key);
        assert_eq!(fourth.bytes, 0);
        assert!(!fourth.stored);
        db.begin_response(&fourth, false, Some(4), None).unwrap();
        db.append_download(&fourth, b"copy", None).unwrap();
        db.store_download(&fourth).unwrap();
        db.prepare_download(&fourth).unwrap();
        assert!(again.play_download(&key, revision).is_err());
        assert_eq!(
            db.save_download_position(&key, revision, 12., 50., false, 1200),
            Err("download-changed".into())
        );
        assert_eq!(
            again.review_download(&key, Some(revision)),
            Err("download-changed".into())
        );
        let latest = db.list_downloads("a").unwrap();
        let current = latest[0]["revision"].as_str().unwrap();
        assert_eq!(
            again.review_download(&key, Some(current)).unwrap()["position"],
            0.
        );
        db.interrupt_download(&key, current, InterruptDownload::Remove)
            .unwrap();
        assert!(db.fail_download(&fourth, "space").is_err());
        assert_eq!(db.list_downloads("a").unwrap(), json!([]));
    }

    #[test]
    fn manual_marks_cover_downloaded_episodes_and_preserve_newer_native_progress() {
        let (_dir, mut db, key) = fixture();
        let mut original = item(&key);
        original.media_type = "episode".into();
        original.media_source_id = Some("stream".into());
        original.season_id = Some("s1".into());
        original.series_id = Some("show".into());
        original.position = 12.;
        let task = db
            .claim_download(key.clone(), DownloadIntent::Save(Box::new(original)))
            .unwrap()
            .unwrap();
        db.begin_response(&task, false, Some(4), None).unwrap();
        db.append_download(&task, b"file", None).unwrap();
        db.store_download(&task).unwrap();
        db.prepare_download(&task).unwrap();
        let (_, initial, revision) = db.open_download(&key).unwrap();
        assert_eq!(initial.position, 12.);
        let mark = |db: &mut MediaStore, id: &str, played: bool, time: i64, revision: i64| {
            db.library_storage(
                serde_json::from_value(json!({
                    "operation":"applyPlayedChange", "slotId":"a", "loginRevision":0,
                    "itemId":id, "played":played, "requestedAt":time, "revision":revision
                }))
                .unwrap(),
            )
            .unwrap();
        };
        let first = db.next_watch_revision().unwrap();
        mark(&mut db, "s1", true, 10, first);
        assert_eq!(db.open_download(&key).unwrap().1.position, 0.);
        assert!(
            db.watch_progress("a", "movie", "stream")
                .unwrap()
                .unwrap()
                .played
        );
        let pending = db.next_watch_revision().unwrap();
        db.save_download_position(&key, &revision, 23., 50., false, 30)
            .unwrap();
        mark(&mut db, "show", false, 30, pending);
        assert_eq!(db.open_download(&key).unwrap().1.position, 23.);
        let next = db.next_watch_revision().unwrap();
        mark(&mut db, "show", false, 30, next);
        let progress = db.watch_progress("a", "movie", "stream").unwrap().unwrap();
        assert_eq!(progress.series_id.as_deref(), Some("show"));
        assert!(progress.synced && !progress.played);
        assert_eq!(db.open_download(&key).unwrap().1.position, 0.);
    }
    #[test]
    fn account_pause_keeps_resumable_bytes_and_rejects_late_native_writes() {
        let (dir, db, key) = fixture();
        let mut other = key.clone();
        other.slot_id = "b".into();
        let mut complete = key.clone();
        complete.version_id = "other".into();
        let saved = start(&db, &complete);
        db.begin_response(&saved, false, Some(4), None).unwrap();
        db.append_download(&saved, b"file", None).unwrap();
        db.store_download(&saved).unwrap();
        db.prepare_download(&saved).unwrap();
        let task = start(&db, &key);
        let second = start(&db, &other);
        let tag = Some("\"tag\"".to_owned());
        db.begin_response(&task, false, Some(8), tag.clone())
            .unwrap();
        db.append_download(&task, b"abcd", None).unwrap();
        let again = MediaStore::open(&dir.path().join("library.sqlite3")).unwrap();
        again.pause_downloads("a").unwrap();
        assert!(db.append_download(&task, b"late", None).is_err());
        assert!(db.fail_download(&task, "request").is_err());
        let resumed = resume(&db, &key);
        assert_eq!(resumed.bytes, 4);
        assert_eq!(resumed.validator, tag);
        assert!(again.open_download(&complete).is_ok());
        db.begin_response(&second, false, None, None).unwrap();
        db.append_download(&second, b"live", None).unwrap();
        assert_eq!(
            again.list_downloads("b").unwrap()[0]["state"],
            "downloading"
        );
    }

    #[test]
    fn recovery_and_cleanup_are_scoped_to_the_owner_and_edition() {
        let (dir, mut db, key) = fixture();
        let mut other = key.clone();
        other.slot_id = "b".into();
        assert!(
            db.claim_download(other.clone(), DownloadIntent::Save(Box::new(item(&key))))
                .is_err()
        );
        let second = start(&db, &other);
        db.begin_response(&second, false, None, None).unwrap();
        db.append_download(&second, b"file", None).unwrap();
        db.store_download(&second).unwrap();
        db.prepare_download(&second).unwrap();
        let second_file = db.open_download(&other).unwrap().0;
        let first = start(&db, &key);
        db.begin_response(&first, false, None, None).unwrap();
        db.append_download(&first, b"saved", None).unwrap();
        let path = db
            .download_root()
            .unwrap()
            .join(db.manifest(&key).unwrap().unwrap().file);
        OpenOptions::new()
            .append(true)
            .open(&path)
            .unwrap()
            .write_all(b"uncommitted")
            .unwrap();
        drop(first);
        let reopened = MediaStore::open(&dir.path().join("library.sqlite3")).unwrap();
        assert_eq!(reopened.list_downloads("a").unwrap()[0]["state"], "paused");
        let resumed = resume(&db, &key);
        assert_eq!(fs::read(&path).unwrap(), b"saved");
        db.fail_download(&resumed, "space").unwrap();
        assert_eq!(reopened.list_downloads("a").unwrap()[0]["error"], "space");
        let last = resume(&db, &key);
        db.delete_connection_slot("a").unwrap();
        assert!(reopened.append_download(&last, b"late", None).is_err());
        assert!(!path.exists());
        assert!(second_file.exists());
        assert!(reopened.open_download(&other).is_ok());
        db.0.execute(
            "UPDATE connection_slot SET is_api_key_admin=1 WHERE slot_id='b'",
            [],
        )
        .unwrap();
        assert!(db.open_download(&other).is_err());
        assert!(db.list_downloads("b").is_err());
        let mut data = serde_json::to_value(item(&other)).unwrap();
        data["url"] = json!("https://example.invalid/?access=secret");
        assert!(serde_json::from_value::<DownloadItem>(data).is_err());
    }
}
