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

use mediamanager_native_playback::{NativePlayer, PlaybackTracks, TrackKind};
use platform::Surface;
use serde::Serialize;
use std::cell::RefCell;
use std::path::{Path, PathBuf};
use tauri::{Manager, WebviewWindow};

struct Playback {
    player: NativePlayer<Surface>,
    file: Option<PathBuf>,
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
        state.player.open(&mpv_path)?;
        if let Err(error) = state.player.set_paused(false) {
            let _ = state.player.stop();
            state.file = None;
            return Err(error);
        }
        state.file = Some(path);
        Ok(())
    })
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Status {
    title: Option<String>,
    track_revision: u64,
    time: f64,
    duration: f64,
    seekable: bool,
    paused: bool,
    ended: bool,
}

#[tauri::command]
fn playback_status(window: WebviewWindow) -> Result<Status, String> {
    let (status_out, next_title) = with_player(|state| {
        if let Some(error) = state.player.take_error() {
            state.file = None;
            return Err(error);
        }
        let status = state.player.status();
        let name = state
            .file
            .as_deref()
            .and_then(Path::file_name)
            .map(|name| name.to_string_lossy().into_owned());
        let title = match &name {
            Some(file) if status.paused => format!("{file} (Paused) | MediaManager"),
            Some(file) => format!("{file} | MediaManager"),
            None => "MediaManager".into(),
        };
        let pending_title = (title != state.window_title).then_some(title);
        Ok((
            Status {
                title: name,
                track_revision: status.track_revision,
                time: status.position.unwrap_or_default(),
                duration: status.duration.unwrap_or_default(),
                seekable: status.seekable,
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

#[tauri::command]
fn select_playback_track(revision: u64, kind: TrackKind, id: u32) -> Result<(), String> {
    with_player(|state| state.player.select_track(revision, kind, id))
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
        state.file = None;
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
            file: None,
            window_title: String::new(),
        })
    });
    if let Some(path) = file {
        open(&path)?;
    }
    window.show()?;
    Ok(())
}

fn main() {
    tauri::Builder::default()
        .invoke_handler(tauri::generate_handler![
            playback_status,
            playback_statistics,
            playback_tracks,
            select_playback_track,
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
