//! Transfer bytes through the originating web engine, including blob URLs and
//! authenticated responses. Only scoped opaque handles leave the native process.
use super::{Reply, error, key_valid, permitted_url};
use serde::Serialize;
use std::cell::RefCell;
use std::collections::HashMap;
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
    if name.is_empty() || name == "incoming.part" {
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
    #[serde(skip)]
    request: String,
    #[serde(skip)]
    path: PathBuf,
}

#[derive(Clone, Default)]
pub(super) struct Transfers(Rc<RefCell<HashMap<String, Item>>>);

impl Transfers {
    fn start(&self, root: &Path, profile: &str, request: String, path: &mut PathBuf) -> bool {
        if !allowed(&request) {
            return false;
        }
        let mut items = self.0.borrow_mut();
        // WKDownload completion supplies only the original URL. Do not mix two
        // live transfers of the same request when one of them fails.
        if items
            .values()
            .any(|i| i.status == "downloading" && i.request == request)
        {
            return false;
        }
        let id = Uuid::new_v4().simple().to_string();
        let dir = root.join(&id);
        if fs::create_dir_all(root).is_err() || fs::create_dir(&dir).is_err() {
            return false;
        }
        let file_name = safe_name(path);
        *path = dir.join("incoming.part");
        let mut url = match Url::parse(&request) {
            Ok(u) => u,
            Err(_) => return false,
        };
        url.set_query(None);
        url.set_fragment(None);
        items.insert(
            id.clone(),
            Item {
                id,
                profile_id: profile.to_owned(),
                file_name,
                url: url.into(),
                received_bytes: 0,
                status: "downloading",
                playable_in_client: false,
                request,
                path: path.clone(),
            },
        );
        true
    }

    fn finish(&self, request: &str, success: bool) {
        let mut items = self.0.borrow_mut();
        let Some(item) = items
            .values_mut()
            .find(|i| i.request == request && i.status == "downloading")
        else {
            return;
        };
        let final_path = item.path.with_file_name(&item.file_name);
        let file = item.path.symlink_metadata().ok().filter(|m| m.is_file());
        if success
            && let Some(file) = file
            && !final_path.exists()
            && fs::rename(&item.path, &final_path).is_ok()
        {
            item.status = "completed";
            item.received_bytes = file.len();
            item.playable_in_client = playable(&final_path);
        } else {
            item.status = "failed";
            let _ = fs::remove_file(&item.path);
            if let Some(dir) = item.path.parent() {
                let _ = fs::remove_dir(dir);
            }
        }
        item.request.clear();
    }

    pub(super) fn attach<'a>(
        &self,
        builder: wry::WebViewBuilder<'a>,
        root: PathBuf,
        profile: String,
        events: Rc<RefCell<super::Events>>,
        rules: super::SiteRules,
    ) -> wry::WebViewBuilder<'a> {
        let started = self.clone();
        let done = self.clone();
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
                started.start(&root, &profile, url, path)
            })
            .with_download_completed_handler(move |url, _, success| done.finish(&url, success))
    }

    pub(super) fn list(&self) -> Reply {
        let mut items = self.0.borrow_mut();
        for item in items.values_mut().filter(|i| i.status == "downloading") {
            if let Ok(meta) = item.path.metadata() {
                item.received_bytes = meta.len();
            }
        }
        serde_json::to_value(items.values().collect::<Vec<_>>()).map_err(error)
    }

    pub(super) fn forget(&self, id: &str) -> Result<(), String> {
        let mut items = self.0.borrow_mut();
        if items.get(id).is_some_and(|i| i.status == "downloading") {
            return Err("Download in progress".into());
        }
        items.remove(id);
        Ok(())
    }
}

pub(super) fn resolve(root: &Path, id: &str, media_only: bool) -> Result<PathBuf, String> {
    if !key_valid(id) {
        return Err("Invalid download handle".into());
    }
    let dir = root.join(id);
    if !dir.symlink_metadata().map_err(error)?.is_dir() {
        return Err("Invalid download directory".into());
    }
    let mut entries = fs::read_dir(&dir).map_err(error)?;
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
            transfers.finish(request, true);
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
