//! Transfer bytes through the originating web engine, including blob URLs and
//! authenticated responses. Only scoped opaque handles leave the native process.
use super::{Reply, error, key_valid, permitted_url};
use serde::Serialize;
use sha2::{Digest, Sha256};
use std::cell::{Cell, RefCell};
use std::collections::HashMap;
use std::fmt::Write as _;
use std::fs;
use std::path::{Path, PathBuf};
use std::rc::Rc;
use tauri::{Manager, Url, WebviewWindow};
use uuid::Uuid;

pub(super) fn allowed(url: &str) -> bool {
    permitted_url(url.strip_prefix("blob:").unwrap_or(url)).is_some()
}

pub(super) fn directory(window: &WebviewWindow, key: &str) -> Result<PathBuf, String> {
    let root = window
        .path()
        .download_dir()
        .or_else(|_| window.path().home_dir().map(|d| d.join("Downloads")))
        .map_err(error)?;
    Ok(root.join("MediaManager").join(key))
}

fn safe_name(path: &Path) -> String {
    let raw = path
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("download");
    let mut name = String::new();
    for c in raw.chars() {
        if name.len() >= 180 {
            break;
        }
        if c.is_control()
            || matches!(c, '/' | '\\' | ':' | '*' | '?' | '"' | '<' | '>' | '|' | '\u{202a}'..='\u{202e}' | '\u{2066}'..='\u{2069}')
        {
            name.push('_');
        } else {
            name.push(c);
        }
    }
    let name = name.trim_matches([' ', '.']);
    let stem = name
        .split('.')
        .next()
        .unwrap_or("")
        .trim()
        .to_ascii_uppercase();
    if name.is_empty() || name.eq_ignore_ascii_case("incoming.part") {
        "download".into()
    } else if matches!(stem.as_str(), "AUX" | "NUL" | "CON" | "PRN")
        || stem.starts_with("COM")
        || stem.starts_with("LPT")
    {
        format!("_{name}")
    } else {
        name.into()
    }
}

fn playable(path: &Path) -> bool {
    let ext = path
        .extension()
        .and_then(|n| n.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    matches!(
        ext.as_str(),
        "mp4"
            | "mkv"
            | "mov"
            | "m4v"
            | "webm"
            | "avi"
            | "ts"
            | "m2ts"
            | "mpeg"
            | "mpg"
            | "flv"
            | "mp3"
            | "aac"
            | "flac"
            | "m4a"
            | "ogg"
            | "oga"
            | "opus"
            | "wav"
            | "aiff"
            | "alac"
            | "wma"
    )
}

pub(super) fn readable(path: &Path) -> bool {
    path.extension()
        .and_then(|ext| ext.to_str())
        .is_some_and(|ext| {
            matches!(
                ext.to_ascii_lowercase().as_str(),
                "epub" | "pdf" | "cbz" | "cbr" | "cb7" | "cbt"
            )
        })
}

// The folder can be edited in the system file manager while the confirmation
// dialog is open. Bind actions to native file metadata without sharing paths.
fn revision(path: &Path, meta: &fs::Metadata) -> Result<String, String> {
    if !meta.is_file() {
        return Err("Download changed".into());
    }
    let name = path
        .file_name()
        .and_then(|value| value.to_str())
        .ok_or("Invalid download name")?;
    let mut digest = Sha256::new();
    digest.update(meta.len().to_le_bytes());
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        digest.update(meta.dev().to_le_bytes());
        digest.update(meta.ino().to_le_bytes());
        digest.update(meta.ctime().to_le_bytes());
        digest.update(meta.ctime_nsec().to_le_bytes());
        digest.update(meta.mtime().to_le_bytes());
        digest.update(meta.mtime_nsec().to_le_bytes());
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        digest.update(meta.creation_time().to_le_bytes());
        digest.update(meta.last_write_time().to_le_bytes());
    }
    digest.update(name.as_bytes());
    let mut revision = String::with_capacity(64);
    for byte in digest.finalize().iter() {
        write!(&mut revision, "{byte:02x}").expect("writing to a string cannot fail");
    }
    Ok(revision)
}

pub(super) fn selected(
    root: &Path,
    id: &str,
    expected: &str,
    media_only: bool,
) -> Result<PathBuf, String> {
    let file = resolve(root, id, media_only)?;
    if revision(&file, &file.symlink_metadata().map_err(error)?)? != expected {
        return Err("Download changed".into());
    }
    Ok(file)
}

pub(super) fn files(root: &Path, ids: Vec<String>) -> Reply {
    if ids.len() > 128 {
        return Err("Invalid download selection".into());
    }
    let items = ids
        .into_iter()
        .filter_map(|id| {
            let path = resolve(root, &id, false).ok()?;
            let file_name = path.file_name()?.to_str()?;
            let metadata = path.symlink_metadata().ok()?;
            let version = revision(&path, &metadata).ok()?;
            Some(
                serde_json::json!({"id": id, "fileName": file_name, "receivedBytes": metadata.len(),
            "revision": version,
            "playableInClient": playable(&path), "readableInClient": readable(&path)}),
            )
        })
        .collect::<Vec<_>>();
    Ok(serde_json::json!({"items":items}))
}

pub(super) fn read_book(
    root: &Path,
    id: &str,
    name: &str,
    size: u64,
    expected: &str,
    offset: u64,
    length: u32,
) -> Reply {
    use base64::{Engine as _, engine::general_purpose::STANDARD};
    use std::io::{Read, Seek, SeekFrom};
    let path = resolve(root, id, false)?;
    if !readable(&path)
        || path.file_name().and_then(|n| n.to_str()) != Some(name)
        || !(1..=262_144).contains(&length)
        || size.saturating_sub(offset) < u64::from(length)
    {
        return Err("Invalid book range".into());
    }
    let mut file = fs::File::open(&path).map_err(error)?;
    let metadata = file.metadata().map_err(error)?;
    if metadata.len() != size || revision(&path, &metadata)? != expected {
        return Err("Download changed".into());
    }
    let mut bytes = vec![0; length as usize];
    file.seek(SeekFrom::Start(offset)).map_err(error)?;
    file.read_exact(&mut bytes).map_err(error)?;
    Ok(serde_json::json!({"data": STANDARD.encode(bytes)}))
}

pub(super) fn target_support() -> Option<&'static str> {
    #[cfg(target_os = "macos")]
    unsafe {
        unsafe extern "C" {
            fn mm_can_download_target() -> bool;
        }
        if !mm_can_download_target() {
            return None;
        }
    }
    Some(if cfg!(windows) { "same-origin" } else { "http" })
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Item {
    id: String,
    profile_id: String,
    file_name: String,
    url: String,
    received_bytes: u64,
    status: &'static str,
    playable_in_client: bool,
    readable_in_client: bool,
    #[serde(skip)]
    cancel: Option<Box<dyn FnOnce()>>,
    #[serde(skip)]
    path: PathBuf,
}

fn transfer_directory(path: &Path) -> Option<&Path> {
    let dir = path.parent()?;
    (path.file_name()? == "incoming.part"
        && key_valid(dir.file_name()?.to_str()?)
        && dir.symlink_metadata().ok()?.is_dir())
    .then_some(dir)
}

fn discard_partial(path: &Path) {
    if let Some(dir) = transfer_directory(path) {
        let _ = fs::remove_file(path);
        let _ = fs::remove_dir(dir);
    }
}

#[derive(Default)]
struct Pool {
    items: RefCell<HashMap<String, Item>>,
    retired: Cell<bool>,
}

impl Pool {
    fn retire(&self) {
        self.retired.set(true);
        // A native cancel can synchronously report failure. Detach all
        // destinations before calling back into the engine.
        let entries = self.items.take();
        for item in entries
            .into_values()
            .filter(|item| item.status == "downloading")
        {
            if let Some(cancel) = item.cancel {
                cancel();
            }
            discard_partial(&item.path);
        }
    }
}

impl Drop for Pool {
    fn drop(&mut self) {
        self.retire();
    }
}

#[derive(Clone, Default)]
pub(super) struct Transfers(Rc<Pool>);

impl Transfers {
    fn start(&self, root: &Path, profile: &str, request: String, path: &mut PathBuf) -> bool {
        if self.0.retired.get() || !allowed(&request) {
            return false;
        }
        let Ok(mut url) = Url::parse(&request) else {
            return false;
        };
        url.set_query(None);
        url.set_fragment(None);
        let id = Uuid::new_v4().simple().to_string();
        let dir = root.join(&id);
        if fs::create_dir_all(root).is_err() || fs::create_dir(&dir).is_err() {
            return false;
        }
        let file_name = safe_name(path);
        *path = dir.join("incoming.part");
        self.0.items.borrow_mut().insert(
            id.clone(),
            Item {
                id,
                profile_id: profile.to_owned(),
                file_name,
                url: url.into(),
                received_bytes: 0,
                status: "downloading",
                playable_in_client: false,
                readable_in_client: false,
                cancel: None,
                path: path.clone(),
            },
        );
        true
    }

    pub(super) fn retire(&self) {
        self.0.retire();
    }

    fn monitor(&self, path: PathBuf, cancel: Box<dyn FnOnce()>) -> Box<dyn FnOnce(bool)> {
        let mut items = self.0.items.borrow_mut();
        let Some(item) = items
            .values_mut()
            .find(|i| i.path == path && i.status == "downloading" && i.cancel.is_none())
        else {
            drop(items);
            cancel();
            return Box::new(|_| {});
        };
        item.cancel = Some(cancel);
        let owner = Rc::downgrade(&self.0);
        Box::new(move |success| {
            if let Some(pool) = owner.upgrade() {
                Transfers(pool).finish(&path, success);
            } else {
                discard_partial(&path);
            }
        })
    }

    fn finish(&self, path: &Path, success: bool) {
        if self.0.retired.get() {
            discard_partial(path);
            return;
        }
        let mut items = self.0.items.borrow_mut();
        let Some(item) = items
            .values_mut()
            .find(|i| i.path == path && i.status == "downloading")
        else {
            return;
        };
        let cancel = item.cancel.take();
        let final_path = item.path.with_file_name(&item.file_name);
        if success
            && transfer_directory(path).is_some()
            && let Ok(file) = item.path.symlink_metadata()
            && file.is_file()
            && final_path
                .symlink_metadata()
                .is_err_and(|e| e.kind() == std::io::ErrorKind::NotFound)
            && fs::rename(&item.path, &final_path).is_ok()
        {
            item.status = "completed";
            item.received_bytes = file.len();
            item.playable_in_client = playable(&final_path);
            item.readable_in_client = readable(&final_path);
        } else {
            item.status = "failed";
            discard_partial(&item.path);
        }
        drop(items);
        drop(cancel);
    }

    pub(super) fn attach<'a>(
        &self,
        builder: wry::WebViewBuilder<'a>,
        root: PathBuf,
        profile: String,
        events: Rc<RefCell<super::Events>>,
        rules: super::SiteRules,
    ) -> wry::WebViewBuilder<'a> {
        let started = Rc::downgrade(&self.0);
        let observer = started.clone();
        builder
            .with_download_started_handler(move |url, path| {
                let state = events.borrow();
                if !rules.allows(
                    state.document.as_ref().unwrap_or(&state.requested_url),
                    |r| r.downloads,
                ) || !rules.allows(&url, |r| r.downloads)
                {
                    return false;
                }
                started
                    .upgrade()
                    .is_some_and(|pool| Transfers(pool).start(&root, &profile, url, path))
            })
            .with_download_monitor(move |path, cancel| {
                if let Some(pool) = observer.upgrade() {
                    Transfers(pool).monitor(path, cancel)
                } else {
                    cancel();
                    Box::new(|_| {})
                }
            })
    }

    pub(super) fn list(&self) -> Reply {
        let mut items = self.0.items.borrow_mut();
        for item in items.values_mut().filter(|i| i.status == "completed") {
            if item
                .path
                .with_file_name(&item.file_name)
                .symlink_metadata()
                .ok()
                .is_none_or(|m| !m.is_file() || m.len() != item.received_bytes)
            {
                item.status = "missing";
                item.playable_in_client = false;
                item.readable_in_client = false;
            }
        }
        for item in items.values_mut().filter(|i| i.status == "downloading") {
            if transfer_directory(&item.path).is_some()
                && let Ok(meta) = item.path.symlink_metadata()
                && meta.is_file()
            {
                item.received_bytes = meta.len();
            }
        }
        serde_json::to_value(items.values().collect::<Vec<_>>()).map_err(error)
    }

    #[cfg(target_os = "macos")]
    fn start_webkit(
        &self,
        tab: &super::Tab,
        root: &Path,
        rules: &super::SiteRules,
        address: &str,
    ) -> Result<(), String> {
        use std::ffi::{CStr, CString, c_char, c_void};
        use wry::WebViewExtMacOS;
        struct Task {
            owner: std::rc::Weak<Pool>,
            rules: super::SiteRules,
            temporary: PathBuf,
        }
        // The WebKit delegate is confined to the main thread and relinquishes the box
        // exactly once on completion, rejection, or disposal of the owning viewport.
        extern "C" fn check(context: *mut c_void, url: *const c_char) -> bool {
            if url.is_null() {
                return false;
            }
            let task = unsafe { &*context.cast::<Task>() };
            let Ok(value) = unsafe { CStr::from_ptr(url) }.to_str() else {
                return false;
            };
            task.owner.upgrade().is_some_and(|pool| !pool.retired.get())
                && permitted_url(value).is_some()
                && task.rules.allows(value, |rule| rule.downloads)
        }
        extern "C" fn done(context: *mut c_void, name: *const c_char, ok: bool) {
            let task = unsafe { Box::from_raw(context.cast::<Task>()) };
            let Some(pool) = task.owner.upgrade() else {
                discard_partial(&task.temporary);
                return;
            };
            if !name.is_null()
                && let Ok(value) = unsafe { CStr::from_ptr(name) }.to_str()
            {
                let mut entries = pool.items.borrow_mut();
                if let Some(item) = entries
                    .values_mut()
                    .find(|i| i.path == task.temporary && i.status == "downloading")
                {
                    item.file_name = safe_name(Path::new(value));
                }
            }
            Transfers(pool).finish(&task.temporary, ok);
        }
        unsafe extern "C" {
            fn mm_download_target(
                view: *const c_void,
                address: *const c_char,
                temporary: *const c_char,
                context: *mut c_void,
                check: extern "C" fn(*mut c_void, *const c_char) -> bool,
                done: extern "C" fn(*mut c_void, *const c_char, bool),
            );
        }
        let url = CString::new(address).map_err(error)?;
        let mut path = PathBuf::from("download");
        if !self.start(root, &tab.profile, address.into(), &mut path) {
            return Err("Cannot start this download".into());
        }
        let file = CString::new(path.to_string_lossy().as_bytes()).map_err(error)?;
        let context = Box::new(Task {
            owner: Rc::downgrade(&self.0),
            rules: rules.clone(),
            temporary: path,
        });
        let web = tab.view.webview();
        unsafe {
            mm_download_target(
                std::ptr::from_ref(&*web).cast(),
                url.as_ptr(),
                file.as_ptr(),
                Box::into_raw(context).cast(),
                check,
                done,
            );
        }
        Ok(())
    }

    pub(super) fn download_target(
        &self,
        tab: &super::Tab,
        root: &Path,
        rules: &super::SiteRules,
        page: &str,
        address: &str,
    ) -> Result<(), String> {
        if tab.events.borrow().crashed
            || tab.events.borrow().loading
            || tab.site_hosts.is_some()
            || tab
                .view
                .url()
                .ok()
                .as_deref()
                .and_then(permitted_url)
                .as_deref()
                != Some(page)
            || permitted_url(address).is_none()
            || !rules.allows(page, |r| r.downloads)
            || !rules.allows(address, |r| r.downloads)
        {
            return Err("Download unavailable for this site".into());
        }
        #[cfg(not(target_os = "macos"))]
        let _ = root;
        #[cfg(target_os = "linux")]
        {
            use webkit2gtk::WebViewExt;
            use wry::WebViewExtUnix;
            tab.view
                .webview()
                .download_uri(address)
                .ok_or("Download unavailable")?;
        }
        #[cfg(windows)]
        {
            // WebView2 honors HTML downloads for same-origin links only. The existing
            // DownloadStarting handler still enforces the final URL and private profile.
            if Url::parse(page).map_err(error)?.origin()
                != Url::parse(address).map_err(error)?.origin()
            {
                return Err("This download requires a same-origin link".into());
            }
            let url = serde_json::to_string(address).map_err(error)?;
            let source = serde_json::to_string(page).map_err(error)?;
            tab.view.evaluate_script(&format!("(()=>{{if(location.href!=={source})return;const a=document.createElement('a');a.href={url};a.download='';a.click()}})()")).map_err(error)?;
        }
        #[cfg(target_os = "macos")]
        self.start_webkit(tab, root, rules, address)?;
        Ok(())
    }

    pub(super) fn forget(&self, id: &str) -> Result<(), String> {
        let mut items = self.0.items.borrow_mut();
        if items.get(id).is_some_and(|i| i.status == "downloading") {
            return Err("Download in progress".into());
        }
        items.remove(id);
        Ok(())
    }
}

// The file manager receives only the parent of a verified, finished transfer.
pub(super) fn folder(root: &Path, id: &str) -> Result<PathBuf, String> {
    let file = resolve(root, id, false)?;
    let parent = file.parent().ok_or("Invalid download directory")?;
    if !parent.is_absolute() {
        return Err("Invalid download directory".into());
    }
    Ok(parent.to_owned())
}

pub(super) fn resolve(root: &Path, id: &str, media_only: bool) -> Result<PathBuf, String> {
    if !key_valid(id) {
        return Err("Invalid download handle".into());
    }
    let dir = root.join(id);
    if !dir.symlink_metadata().map_err(error)?.is_dir() {
        return Err("Invalid download directory".into());
    }
    // Finder may leave view metadata behind after the folder is opened.
    let mut entries = fs::read_dir(&dir)
        .map_err(error)?
        .filter(|entry| !entry.as_ref().is_ok_and(|e| e.file_name() == ".DS_Store"));
    let file = entries.next().ok_or("Download missing")?.map_err(error)?;
    let path = file.path();
    if entries.next().is_some()
        || !file.file_type().map_err(error)?.is_file()
        || file.file_name() == "incoming.part"
        || (media_only && !playable(&path))
    {
        return Err("Download unavailable".into());
    }
    Ok(path)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn folder_requires_a_finished_transfer_in_the_original_profile() {
        let root = std::env::temp_dir().join(Uuid::new_v4().to_string());
        let id = Uuid::new_v4().simple().to_string();
        let dir = root.join(&id);
        fs::create_dir_all(&dir).unwrap();
        fs::write(dir.join("incoming.part"), [1]).unwrap();
        assert!(folder(&root, &id).is_err());
        fs::rename(dir.join("incoming.part"), dir.join("archive.zip")).unwrap();
        fs::write(dir.join(".DS_Store"), []).unwrap();
        assert_eq!(folder(&root, &id).unwrap(), dir);
        assert!(folder(&root.join("other"), &id).is_err());
        assert!(folder(&root, "../other").is_err());
        fs::write(dir.join("unexpected.txt"), []).unwrap();
        assert!(folder(&root, &id).is_err());
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn reads_only_bounded_slices_from_completed_books_in_the_original_profile() {
        let root = std::env::temp_dir().join(Uuid::new_v4().to_string());
        let id = Uuid::new_v4().simple().to_string();
        let dir = root.join(&id);
        fs::create_dir_all(&dir).unwrap();
        let path = dir.join("book.CBZ");
        fs::write(&path, [1, 2, 3, 4]).unwrap();
        let version = revision(&path, &path.metadata().unwrap()).unwrap();
        assert_eq!(
            read_book(&root, &id, "book.CBZ", 4, &version, 1, 2).unwrap()["data"],
            "AgM="
        );
        for (size, offset, length) in [
            (4, 0, 0),
            (4, 3, 2),
            (5, 0, 1),
            (4, u64::MAX, 1),
            (262_145, 0, 262_145),
        ] {
            assert!(read_book(&root, &id, "book.CBZ", size, &version, offset, length).is_err());
        }
        assert!(read_book(&root, "..", "book.CBZ", 4, &version, 0, 1).is_err());
        assert!(read_book(&root, &id, "other.CBZ", 4, &version, 0, 1).is_err());
        assert!(read_book(&root, &id, "book.CBZ", 4, "stale", 0, 1).is_err());
        let movie = dir.join("movie.mp4");
        fs::rename(path, &movie).unwrap();
        assert!(read_book(&root, &id, "movie.mp4", 4, &version, 0, 1).is_err());
        assert!(selected(&root, &id, &version, false).is_err());
        let list = files(&root, vec![id.clone()]).unwrap();
        let current = list["items"][0]["revision"].as_str().unwrap();
        assert_eq!(current.len(), 64);
        assert!(
            current
                .bytes()
                .all(|byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f'))
        );
        assert_eq!(selected(&root, &id, current, true).unwrap(), movie);
        fs::write(&movie, [1, 2, 3, 4, 5]).unwrap();
        assert!(selected(&root, &id, current, true).is_err());
        assert!(selected(&root, &id, current, false).is_err());
        assert_eq!(fs::read(&movie).unwrap(), [1, 2, 3, 4, 5]);
        fs::remove_file(movie).unwrap();
        fs::remove_dir(dir).unwrap();
        fs::remove_dir(root).unwrap();
    }

    #[test]
    fn identical_requests_finish_independently_and_retirement_cannot_publish_late_bytes() {
        let root = std::env::temp_dir().join(Uuid::new_v4().to_string());
        let transfers = Transfers::default();
        let request = "https://example.test/clip?session=hidden";
        let begin = || {
            let mut path = PathBuf::from("clip.mp4");
            assert!(transfers.start(&root, "default", request.into(), &mut path));
            path
        };
        let first = begin();
        let second = begin();
        assert_ne!(first, second);
        let failed = transfers.monitor(
            first.clone(),
            Box::new(|| panic!("unexpected cancellation")),
        );
        let saved = transfers.monitor(
            second.clone(),
            Box::new(|| panic!("unexpected cancellation")),
        );
        fs::write(&first, [1]).unwrap();
        fs::write(&second, [2, 3]).unwrap();
        saved(true);
        failed(false);
        let committed = second.with_file_name("clip.mp4");
        assert_eq!(fs::read(&committed).unwrap(), [2, 3]);
        assert!(!first.parent().unwrap().exists());
        let third = begin();
        fs::write(&third, [4, 5]).unwrap();
        let count = Rc::new(Cell::new(0));
        let cancelled = count.clone();
        let observer = transfers.clone();
        let done = transfers.monitor(
            third.clone(),
            Box::new(move || {
                assert_eq!(observer.list().unwrap(), serde_json::json!([]));
                cancelled.set(cancelled.get() + 1);
            }),
        );
        transfers.retire();
        transfers.retire();
        assert_eq!(count.get(), 1);
        assert!(!transfers.start(&root, "default", request.into(), &mut PathBuf::default()));
        assert!(!third.parent().unwrap().exists());
        // A platform operation that already held the destination may still finish.
        fs::create_dir(third.parent().unwrap()).unwrap();
        fs::write(&third, [4, 5, 6]).unwrap();
        done(true);
        assert!(!third.parent().unwrap().exists());
        assert_eq!(fs::read(&committed).unwrap(), [2, 3]);
        fs::remove_file(committed).unwrap();
        fs::remove_dir(second.parent().unwrap()).unwrap();
        fs::remove_dir(root).unwrap();
    }

    #[test]
    fn dropping_the_last_owner_cancels_once_even_with_a_reentrant_native_callback() {
        let root = std::env::temp_dir().join(Uuid::new_v4().to_string());
        let transfers = Transfers::default();
        let mut path = PathBuf::from("Incoming.Part");
        assert!(transfers.start(
            &root,
            "default",
            "https://example.test/file".into(),
            &mut path
        ));
        assert_eq!(transfers.list().unwrap()[0]["fileName"], "download");
        fs::write(&path, [1]).unwrap();
        let callback = Rc::new(Cell::new(None::<Box<dyn FnOnce(bool)>>));
        let report = callback.clone();
        let done = transfers.monitor(
            path.clone(),
            Box::new(move || {
                report.take().unwrap()(false);
            }),
        );
        callback.set(Some(done));
        drop(transfers);
        assert!(callback.take().is_none());
        assert!(!path.parent().unwrap().exists());
        fs::remove_dir(root).unwrap();
    }

    #[test]
    fn commits_private_transfers_without_exporting_paths_or_request_credentials() {
        let root = std::env::temp_dir().join(Uuid::new_v4().to_string());
        let transfers = Transfers::default();
        for request in [
            "https://example.test/clip?session=hidden",
            "blob:https://example.test/id",
        ] {
            let mut path = PathBuf::from("a/b/clip.mp4");
            assert!(transfers.start(&root, "default", request.into(), &mut path));
            fs::write(&path, [1, 2, 3]).unwrap();
            let list = transfers.list().unwrap();
            assert!(!list.to_string().contains("hidden"));
            assert!(list[0].get("path").is_none());
            let id = list[0]["id"].as_str().unwrap();
            assert!(resolve(&root, id, true).is_err());
            assert_eq!(list[0]["receivedBytes"], 3);
            transfers.monitor(path, Box::new(|| panic!("completed download cancelled")))(true);
            let final_path = resolve(&root, id, true).unwrap();
            assert_eq!(final_path.file_name().unwrap(), "clip.mp4");
            transfers.forget(id).unwrap();
            assert!(final_path.is_file());
            fs::remove_file(final_path).unwrap();
            fs::remove_dir(root.join(id)).unwrap();
        }
        assert!(resolve(&root, "../other", false).is_err());
        assert!(!allowed("blob:file:///etc/file"));
        assert_eq!(safe_name(Path::new("NUL.mov")), "_NUL.mov");
        fs::remove_dir(root).unwrap();
    }
}
