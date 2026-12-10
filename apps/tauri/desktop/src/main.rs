#![cfg_attr(all(windows, not(debug_assertions)), windows_subsystem = "windows")]

#[cfg(target_os = "linux")]
#[path = "linux.rs"]
mod platform;
#[cfg(target_os = "macos")]
#[path = "macos.rs"]
mod platform;
#[cfg(windows)]
#[path = "windows.rs"]
mod platform;

#[path = "../../playback/library_http.rs"]
mod library_http;
#[path = "../../playback/network.rs"]
mod network;
#[path = "../../playback/settings_frame.rs"]
mod settings_frame;

use mediamanager_native_playback::{NativePlayer, PlaybackTracks, TrackKind};
use network::{NetworkMedia, RemoteSubtitle};
use platform::Surface;
use serde::Serialize;
use std::cell::RefCell;
use std::io::Read;
use std::path::{Path, PathBuf};
use tauri::{Manager, WebviewWindow};

struct Playback {
    player: NativePlayer<Surface>,
    title: Option<String>,
    local_file: Option<PathBuf>,
    window_title: String,
}

thread_local! { static PLAYBACK: RefCell<Option<Playback>> = const { RefCell::new(None) }; }

fn with_player<T>(action: impl FnOnce(&mut Playback) -> Result<T, String>) -> Result<T, String> {
    PLAYBACK
        .with_borrow_mut(|state| action(state.as_mut().ok_or("The native surface is unavailable")?))
}

fn mpv_path_string(path: &Path) -> Result<String, String> {
    let raw = path.to_str().ok_or("The file name is not valid UTF-8")?;
    #[cfg(windows)]
    {
        if let Some(unc) = raw.strip_prefix(r"\\?\UNC\") {
            return Ok(format!(r"\\{unc}"));
        }
        if let Some(stripped) = raw.strip_prefix(r"\\?\") {
            if stripped.len() < 248 {
                return Ok(stripped.to_owned());
            }
        }
    }
    Ok(raw.to_owned())
}

fn open(path: &Path) -> Result<(), String> {
    let path = path.canonicalize().map_err(|e| e.to_string())?;
    if !path.is_file() {
        return Err("Select a local media file".into());
    }
    let mpv_path = mpv_path_string(&path)?;
    with_player(|state| {
        state.local_file = None;
        state.player.open(&mpv_path)?;
        if let Err(error) = state.player.set_paused(false) {
            let _ = state.player.stop();
            state.title = None;
            return Err(error);
        }
        state.title = path
            .file_name()
            .map(|name| name.to_string_lossy().into_owned());
        state.local_file = Some(path);
        Ok(())
    })
}

#[tauri::command]
fn open_network(window: WebviewWindow, media: NetworkMedia) -> Result<(), String> {
    if window.label() != "player" {
        return Err("Network media requires the player window".into());
    }
    let url = media.validate()?;
    with_player(|state| {
        state
            .player
            .open_at(url.as_str(), media.seconds, media.paused)?;
        state.title = Some(media.title);
        state.local_file = None;
        Ok(())
    })
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Status {
    title: Option<String>,
    can_read_local_companion: bool,
    track_revision: u64,
    time: f64,
    duration: f64,
    seekable: bool,
    buffering: bool,
    paused: bool,
    ended: bool,
}

#[tauri::command]
fn playback_status(window: WebviewWindow) -> Result<Status, String> {
    let (status_out, next_title) = with_player(|state| {
        if let Some(error) = state.player.take_error() {
            state.title = None;
            return Err(error);
        }
        let status = state.player.status();
        let name = state.title.clone();
        let title = match &name {
            Some(file) if status.paused => format!("{file} (Paused) | MediaManager"),
            Some(file) => format!("{file} | MediaManager"),
            None => "MediaManager".into(),
        };
        let pending_title = (title != state.window_title).then_some(title);
        Ok((
            Status {
                title: name,
                can_read_local_companion: state.local_file.is_some(),
                track_revision: status.track_revision,
                time: status.position.unwrap_or_default(),
                duration: status.duration.unwrap_or_default(),
                seekable: status.seekable,
                buffering: status.buffering,
                paused: status.paused,
                ended: status.ended,
            },
            pending_title,
        ))
    })?;
    // Update the OS window title outside the RefCell borrow to avoid re-entrant BorrowMutError (M-04).
    if let Some(title) = next_title {
        window.set_title(&title).map_err(|e| e.to_string())?;
        let _ = with_player(|state| {
            state.window_title = title;
            Ok(())
        });
    }
    Ok(status_out)
}

#[tauri::command]
fn playback_statistics() -> Result<mediamanager_native_playback::PlaybackStatistics, String> {
    with_player(|state| Ok(state.player.statistics()))
}

#[tauri::command]
fn playback_tracks() -> Result<PlaybackTracks, String> {
    with_player(|state| Ok(state.player.tracks()))
}

async fn selected_local_file(window: WebviewWindow, revision: u64) -> Result<PathBuf, String> {
    if window.label() != "player" {
        return Err("Local media requires the player window".into());
    }
    let (send, mut receive) = tauri::async_runtime::channel(1);
    window
        .run_on_main_thread(move || {
            let file = with_player(|state| {
                if revision == 0 || state.player.status().track_revision != revision {
                    return Err("The selected media has changed".into());
                }
                state
                    .local_file
                    .clone()
                    .ok_or_else(|| "Select a local file".into())
            });
            let _ = send.try_send(file);
        })
        .map_err(|e| e.to_string())?;
    receive.recv().await.ok_or("The player is unavailable")?
}

#[tauri::command]
async fn playback_fingerprint(
    window: WebviewWindow,
    revision: u64,
) -> Result<serde_json::Value, String> {
    let path = selected_local_file(window, revision).await?;
    tauri::async_runtime::spawn_blocking(move || {
        let file = std::fs::File::open(path).map_err(|e| e.to_string())?;
        let size = file.metadata().map_err(|e| e.to_string())?.len();
        let mut digest = md5::Context::new();
        std::io::copy(&mut file.take(16 * 1024 * 1024), &mut digest).map_err(|e| e.to_string())?;
        Ok(serde_json::json!({ "fileSizeBytes": size, "prefixMd5": format!("{:x}", digest.finalize()) }))
    }).await.map_err(|e| e.to_string())?
}

#[tauri::command]
async fn playback_comment_sidecar(
    window: WebviewWindow,
    revision: u64,
) -> Result<Option<String>, String> {
    let path = selected_local_file(window, revision)
        .await?
        .with_extension("xml");
    tauri::async_runtime::spawn_blocking(move || {
        let meta = match path.symlink_metadata() {
            Ok(meta) => meta,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
            Err(error) => return Err(error.to_string()),
        };
        if !meta.is_file() {
            return Ok(None);
        }
        const LIMIT: u64 = 16 * 1024 * 1024;
        if meta.len() > LIMIT {
            return Err("size".into());
        }
        let mut bytes = Vec::new();
        std::fs::File::open(path)
            .and_then(|f| f.take(LIMIT + 1).read_to_end(&mut bytes))
            .map_err(|e| e.to_string())?;
        if bytes.len() as u64 > LIMIT {
            return Err("size".into());
        }
        String::from_utf8(bytes).map(Some).map_err(|_| "xml".into())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
fn select_playback_track(revision: u64, kind: TrackKind, id: u32) -> Result<(), String> {
    with_player(|state| state.player.select_track(revision, kind, id))
}

#[tauri::command]
fn playback_track_delay(revision: u64, kind: TrackKind, milliseconds: f64) -> Result<(), String> {
    with_player(|state| state.player.set_track_delay(revision, kind, milliseconds))
}

#[tauri::command]
fn load_remote_subtitle(window: WebviewWindow, subtitle: RemoteSubtitle) -> Result<u32, String> {
    if window.label() != "player" {
        return Err("Subtitles require the player window".into());
    }
    let url = network::media_url(&subtitle.url)?;
    with_player(|state| {
        state.player.load_subtitle(
            subtitle.revision,
            url.as_str(),
            &subtitle.title,
            &subtitle.language,
        )
    })
}

#[tauri::command]
fn choose_file(window: WebviewWindow) -> Result<(), String> {
    if let Some(path) = platform::pick(&window)? {
        open(&path)?;
    }
    Ok(())
}

#[tauri::command]
fn set_paused(paused: bool) -> Result<(), String> {
    with_player(|state| state.player.set_paused(paused))
}

#[tauri::command]
fn seek(seconds: f64) -> Result<(), String> {
    with_player(|state| state.player.seek(seconds))
}

#[tauri::command]
fn stop() -> Result<(), String> {
    with_player(|state| {
        state.player.stop()?;
        state.title = None;
        state.local_file = None;
        Ok(())
    })
}

#[tauri::command]
fn fullscreen(window: WebviewWindow, enabled: bool) -> Result<(), String> {
    window.set_fullscreen(enabled).map_err(|e| e.to_string())
}

fn setup(window: &WebviewWindow) -> Result<(), Box<dyn std::error::Error>> {
    let mut software = false;
    let mut file = None;
    for arg in std::env::args_os().skip(1) {
        if arg == "--software-gpu" {
            software = true;
        } else if file.is_none() {
            file = Some(PathBuf::from(arg));
        } else {
            return Err("Pass one local media file at a time".into());
        }
    }
    let surface = platform::create(window)?;
    #[cfg(any(target_os = "macos", target_os = "linux"))]
    let player = surface.attach(software)?;
    #[cfg(windows)]
    let player = NativePlayer::attach(surface, software)?;
    PLAYBACK.with_borrow_mut(|state| {
        *state = Some(Playback {
            player,
            title: None,
            local_file: None,
            window_title: String::new(),
        })
    });
    if let Some(path) = file {
        open(&path)?;
    }
    window.show()?;
    Ok(())
}

#[tauri::command]
async fn library_storage(
    webview: tauri::Webview,
    request: mediamanager_storage::LibraryStorageRequest,
) -> Result<serde_json::Value, String> {
    mediamanager_storage::LibraryDatabase::execute(webview, request).await
}

#[tauri::command]
async fn library_http(
    webview: tauri::Webview,
    request: library_http::LibraryHttpRequest,
) -> Result<library_http::LibraryHttpReply, String> {
    library_http::LibraryHttp::execute(webview, request).await
}

fn main() {
    tauri::Builder::default()
        .register_uri_scheme_protocol("settings-frame", |_context, request| {
            settings_frame::serve(request)
        })
        .manage(mediamanager_storage::LibraryDatabase::default())
        .manage(library_http::LibraryHttp::default())
        .invoke_handler(tauri::generate_handler![
            library_storage,
            library_http,
            playback_status,
            playback_statistics,
            playback_tracks,
            playback_fingerprint,
            playback_comment_sidecar,
            select_playback_track,
            playback_track_delay,
            load_remote_subtitle,
            open_network,
            choose_file,
            set_paused,
            seek,
            stop,
            fullscreen
        ])
        .setup(|app| {
            setup(
                &app.get_webview_window("player")
                    .ok_or("Missing player window")?,
            )
        })
        .run(tauri::generate_context!())
        .expect("Cannot run the MediaManager desktop player");
}
