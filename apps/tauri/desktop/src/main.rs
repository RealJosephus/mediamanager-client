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
#[path = "../../playback/offline.rs"]
mod offline;
mod quality_network;
#[path = "../../web-policy/script_http.rs"]
mod script_http;
#[path = "../../playback/settings_frame.rs"]
mod settings_frame;
mod web_engine;
mod window_shutdown;

// WebView2 has a fixed environment for the lifetime of a profile. Its
// authenticated local proxy reads the current policy on each new connection.
#[cfg(windows)]
pub(crate) async fn refresh_web_proxy(_: &tauri::Webview) -> Result<(), String> {
    Ok(())
}

#[cfg(any(target_os = "linux", target_os = "macos"))]
pub(crate) async fn refresh_web_proxy(webview: &tauri::Webview) -> Result<(), String> {
    let (send, receive) = tokio::sync::oneshot::channel();
    webview
        .run_on_main_thread(move || {
            #[cfg(target_os = "linux")]
            let updated = web_engine::refresh_linux_proxy();
            #[cfg(target_os = "macos")]
            let updated = web_engine::refresh_apple_proxy();
            let _ = send.send(updated);
        })
        .map_err(|_| "Cannot update browser proxy")?;
    receive.await.map_err(|_| "Cannot update browser proxy")?
}

use mediamanager_native_playback::{NativePlayer, PlaybackTracks, TrackKind};
use network::{NetworkMedia, RemoteSubtitle};
use platform::Surface;
use serde::Serialize;
use std::cell::RefCell;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, UNIX_EPOCH};
use tauri::{Manager, WebviewWindow};

struct Playback {
    protected_content: bool,
    player: NativePlayer<Surface>,
    #[cfg(target_os = "macos")]
    picture: Option<platform::Picture>,
    #[cfg(target_os = "macos")]
    picture_capable_revision: Option<u64>,
    #[cfg(target_os = "macos")]
    ended_picture: Option<FinalClock>,
    title: Option<String>,
    local_file: Option<PathBuf>,
    window_title: String,
    deadline: Option<Arc<u64>>,
    expired_clock: Option<FinalClock>,
}

#[derive(Clone, Copy, Serialize)]
#[serde(rename_all = "camelCase")]
struct FinalClock {
    track_revision: u64,
    time: Option<f64>,
    duration: Option<f64>,
    paused: bool,
    ended: bool,
}

thread_local! { static PLAYBACK: RefCell<Option<Playback>> = const { RefCell::new(None) }; }

fn remaining(deadline: u64) -> Duration {
    let now = UNIX_EPOCH.elapsed().unwrap_or(Duration::MAX);
    Duration::from_millis(deadline).saturating_sub(now)
}

impl From<&mediamanager_native_playback::PlaybackStatus> for FinalClock {
    fn from(last: &mediamanager_native_playback::PlaybackStatus) -> Self {
        Self {
            track_revision: last.track_revision,
            time: last.position,
            duration: last.duration,
            paused: last.paused,
            ended: last.ended,
        }
    }
}

impl Playback {
    fn status(&self) -> mediamanager_native_playback::PlaybackStatus {
        let mut status = self.player.status();
        let last = self.expired_clock;
        #[cfg(target_os = "macos")]
        let last = last.or(self
            .ended_picture
            .filter(|clock| clock.track_revision == status.track_revision));
        if let Some(last) = last {
            status.position = last.time;
            status.duration = last.duration;
            status.paused = last.paused;
            status.ended = last.ended;
        }
        status
    }

    fn clock(&self) -> FinalClock {
        self.expired_clock
            .unwrap_or_else(|| FinalClock::from(&self.status()))
    }

    fn clear_authorization(&mut self) {
        self.deadline = None;
        self.expired_clock = None;
        #[cfg(target_os = "macos")]
        {
            self.ended_picture = None;
        }
    }

    fn arm_deadline(&mut self, window: WebviewWindow, deadline: u64) {
        // Keep the timer independent of WebView throttling, including when
        // only a Picture in Picture window is visible. A new open drops its
        // predecessor's only strong reference even if both grants end together.
        let current = Arc::new(deadline);
        let owner = Arc::downgrade(&current);
        self.deadline = Some(current);
        tauri::async_runtime::spawn(async move {
            while owner.strong_count() > 0 {
                let left = remaining(deadline);
                if left.is_zero() {
                    let _ = window.run_on_main_thread(move || {
                        if owner.upgrade().is_some() {
                            let _ = with_player(|_| Ok(()));
                        }
                    });
                    return;
                }
                tokio::time::sleep(left.min(Duration::from_secs(1))).await;
            }
        });
    }

    fn expire_if_due(&mut self) -> Result<(), String> {
        if self
            .deadline
            .as_ref()
            .is_some_and(|at| remaining(**at).is_zero())
        {
            let last = self.clock();
            #[cfg(target_os = "macos")]
            let _ = platform::close_picture(self);
            self.player.surface().present(None);
            self.player.stop()?;
            self.deadline = None;
            self.expired_clock = Some(last);
            self.title = None;
        }
        Ok(())
    }
}

fn with_player<T>(action: impl FnOnce(&mut Playback) -> Result<T, String>) -> Result<T, String> {
    PLAYBACK.with_borrow_mut(|state| {
        let player = state.as_mut().ok_or("The native surface is unavailable")?;
        player.expire_if_due()?;
        action(player)
    })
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
        #[cfg(target_os = "macos")]
        platform::close_picture(state)?;
        state.local_file = None;
        state.title = None;
        state.player.open(&mpv_path)?;
        state.clear_authorization();
        state.protected_content = false;
        state.title = path
            .file_name()
            .map(|name| name.to_string_lossy().into_owned());
        state.local_file = Some(path);
        Ok(())
    })
}

#[tauri::command]
fn open_network(
    window: WebviewWindow,
    media: NetworkMedia,
    site: Option<web_engine::PageSource>,
) -> Result<(), String> {
    if window.label() != "player" {
        return Err("Network media requires the player window".into());
    }
    let url = media.validate()?;
    if site.is_some()
        && (url.scheme() != "https" || url.port().is_some() || media.protected_content)
    {
        return Err("Invalid site resource".into());
    }
    let site_request = site
        .map(|source| web_engine::site_request(source, &url))
        .transpose()?;
    with_player(|state| {
        #[cfg(target_os = "macos")]
        platform::close_picture(state)?;
        state.player.open_at_with_options(
            url.as_str(),
            media.seconds,
            media.paused,
            None,
            None,
            mediamanager_native_playback::PlaybackOptions {
                protected: media.protected_content,
                media_referrer: media.media_referrer,
                site_request,
                source_plugin_id: media.source_plugin_id,
                local_recovery: media.local_recovery,
                ..Default::default()
            },
        )?;
        state.protected_content = media.protected_content;
        state.title = Some(media.title);
        state.local_file = None;
        state.clear_authorization();
        if let Some(deadline) = media.expires_at_ms {
            state.arm_deadline(window, deadline);
        }
        Ok(())
    })
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Status {
    title: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    network_playback_error: Option<&'static str>,
    #[cfg(target_os = "macos")]
    window_fullscreen: Option<bool>,
    #[cfg(target_os = "macos")]
    picture_in_picture_available: bool,
    #[cfg(target_os = "macos")]
    picture_in_picture_active: bool,
    can_read_local_companion: bool,
    video_mask_providers: Vec<String>,
    playback_filters: Vec<mediamanager_native_playback::FilterKind>,
    video_shader_available: bool,
    apple_silicon: bool,
    shader_adapter: Option<String>,
    track_revision: u64,
    subtitle_collision: bool,
    subtitle_rows: u32,
    levels: mediamanager_native_playback::PlaybackLevels,
    music_from: Option<u64>,
    buffering: bool,
    time: f64,
    duration: f64,
    seekable: bool,
    paused: bool,
    ended: bool,
}

#[tauri::command]
fn playback_status(window: WebviewWindow) -> Result<Status, String> {
    // AppKit may handle Escape without sending a key event to WKWebView.
    #[cfg(target_os = "macos")]
    let window_fullscreen = window.is_fullscreen().ok();
    let (status_out, next_title) = with_player(|state| {
        if let Some(error) = state.player.take_error() {
            #[cfg(target_os = "macos")]
            let _ = platform::close_picture(state);
            state.title = None;
            return Err(error);
        }
        let status = state.status();
        #[cfg(target_os = "macos")]
        let picture_in_picture_available = platform::update_picture(state, &status)?;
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
                network_playback_error: state.expired_clock.is_some().then_some("expired"),
                #[cfg(target_os = "macos")]
                window_fullscreen,
                #[cfg(target_os = "macos")]
                picture_in_picture_available,
                #[cfg(target_os = "macos")]
                picture_in_picture_active: state.picture.is_some() && picture_in_picture_available,
                can_read_local_companion: state.local_file.is_some(),
                video_mask_providers: if state.protected_content {
                    vec![]
                } else {
                    status.video_mask_providers
                },
                playback_filters: if state.protected_content {
                    vec![]
                } else {
                    status.playback_filters
                },
                video_shader_available: !state.protected_content && status.video_shader_available,
                apple_silicon: cfg!(all(target_os = "macos", target_arch = "aarch64")),
                shader_adapter: state.player.shader_adapter(),
                track_revision: status.track_revision,
                subtitle_collision: status.subtitle_collision,
                subtitle_rows: status.subtitle_rows,
                levels: status.levels,
                music_from: status.music_from,
                buffering: status.buffering,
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
fn update_foreground_mask(
    window: WebviewWindow,
    revision: u64,
    update: String,
) -> Result<(), String> {
    if window.label() != "player" {
        return Err("Player window required".into());
    }
    with_player(|state| {
        if state.protected_content {
            return Err("Protected video surface".into());
        }
        state.player.update_foreground_mask(revision, &update)
    })
}

#[tauri::command]
fn set_video_shaders(
    window: WebviewWindow,
    revision: u64,
    selection: String,
) -> Result<(), String> {
    if window.label() != "player" {
        return Err("Player window required".into());
    }
    let cache = window.path().app_cache_dir().map_err(|e| e.to_string())?;
    with_player(|state| {
        if state.protected_content {
            return Err("Protected video surface".into());
        }
        state.player.set_video_shaders(revision, &selection, &cache)
    })
}

#[tauri::command]
fn playback_filter(
    window: WebviewWindow,
    revision: u64,
    request: String,
) -> Result<String, String> {
    if window.label() != "player" {
        return Err("Player window required".into());
    }
    with_player(|state| {
        if state.protected_content {
            return Err("Protected media".into());
        }
        state.player.playback_filter(revision, &request)
    })
}

#[tauri::command]
fn timeline_preview(
    window: WebviewWindow,
    revision: u64,
    request: String,
) -> Result<String, String> {
    if window.label() != "player" {
        return Err("Player window required".into());
    }
    with_player(|state| {
        if state.protected_content {
            return Ok("empty".into());
        }
        state.player.timeline_preview(revision, &request)
    })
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
fn select_rendition(revision: u64, id: u32) -> Result<(), String> {
    with_player(|state| state.player.select_rendition(revision, id))
}

#[tauri::command]
fn select_playback_track(revision: u64, kind: TrackKind, id: u32) -> Result<(), String> {
    with_player(|state| state.player.select_track(revision, kind, id))
}

#[tauri::command]
fn playback_level(revision: u64, key: String, value: f64) -> Result<(), String> {
    with_player(|state| state.player.set_playback_level(revision, &key, value))
}

#[tauri::command]
fn playback_track_delay(revision: u64, kind: TrackKind, milliseconds: f64) -> Result<(), String> {
    with_player(|state| state.player.set_track_delay(revision, kind, milliseconds))
}

#[tauri::command]
fn select_library_video(window: WebviewWindow, revision: u64, url: String) -> Result<(), String> {
    if window.label() != "player" {
        return Err("Player window required".into());
    }
    with_player(|state| {
        if state.protected_content {
            return Err("Protected media".into());
        }
        state.player.select_library_video(revision, &url)
    })
}

#[tauri::command]
fn queue_music(
    window: WebviewWindow,
    revision: u64,
    url: String,
    gain_db: f64,
    source_plugin_id: Option<String>,
) -> Result<(), String> {
    if window.label() != "player" {
        return Err("Player window required".into());
    }
    with_player(|state| {
        if state.protected_content {
            return Err("Protected media".into());
        }
        state.player.queue_music(
            revision,
            &url,
            gain_db,
            source_plugin_id.as_deref().unwrap_or_default(),
        )
    })
}

#[tauri::command]
fn load_library_audio(window: WebviewWindow, revision: u64, url: String) -> Result<String, String> {
    if window.label() != "player" {
        return Err("Player window required".into());
    }
    with_player(|state| {
        if state.protected_content {
            return Err("Protected media".into());
        }
        state.player.load_library_audio(revision, &url)
    })
}

#[tauri::command]
fn subtitle_control(window: WebviewWindow, revision: u64, request: String) -> Result<u32, String> {
    if window.label() != "player" {
        return Err("Subtitles require the player window".into());
    }
    with_player(|state| state.player.subtitle_control(revision, &request))
}

#[tauri::command]
fn load_remote_subtitle(window: WebviewWindow, subtitle: RemoteSubtitle) -> Result<u32, String> {
    if window.label() != "player" {
        return Err("Subtitles require the player window".into());
    }
    with_player(|state| {
        state.player.load_subtitle(
            subtitle.revision,
            &subtitle.source,
            &subtitle.title,
            &subtitle.language,
        )
    })
}

#[tauri::command]
fn choose_file(window: WebviewWindow, audio_only: Option<bool>) -> Result<(), String> {
    if let Some(path) = platform::pick(&window, audio_only.unwrap_or(false))? {
        open(&path)?;
    }
    Ok(())
}

#[tauri::command]
fn set_paused(paused: bool) -> Result<(), String> {
    with_player(|state| {
        state.player.set_paused(paused)?;
        #[cfg(target_os = "macos")]
        if !paused {
            state.ended_picture = None;
        }
        Ok(())
    })
}

#[tauri::command]
fn seek(seconds: f64) -> Result<(), String> {
    with_player(|state| {
        state.player.seek(seconds)?;
        #[cfg(target_os = "macos")]
        {
            state.ended_picture = None;
        }
        Ok(())
    })
}

#[tauri::command]
fn stop() -> Result<Option<FinalClock>, String> {
    with_player(|state| {
        let last = state.clock();
        #[cfg(target_os = "macos")]
        platform::close_picture(state)?;
        state.player.surface().present(None);
        state.player.stop()?;
        state.clear_authorization();
        state.title = None;
        state.local_file = None;
        Ok((last.track_revision > 0).then_some(last))
    })
}

#[tauri::command]
fn fullscreen(window: WebviewWindow, enabled: bool) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    if enabled {
        with_player(|state| {
            state.player.surface().prepare_fullscreen();
            Ok(())
        })?;
    }
    window.set_fullscreen(enabled).map_err(|e| e.to_string())
}

#[tauri::command]
fn window_caption(
    window: WebviewWindow,
    action: String,
    bounds: Option<[i32; 4]>,
) -> Result<serde_json::Value, String> {
    if window.label() != "player" {
        return Err("Player window required".into());
    }
    #[cfg(not(windows))]
    let _ = bounds;
    let maximized = window.is_maximized().map_err(|e| e.to_string())?;
    match action.as_str() {
        "attach" => {
            window.set_decorations(false).map_err(|e| e.to_string())?;
            #[cfg(target_os = "macos")]
            AsRef::<tauri::Webview>::as_ref(&window)
                .set_focus()
                .map_err(|e| e.to_string())?;
            return Ok(serde_json::json!({
                "platform": std::env::consts::OS, "maximized": maximized,
            }));
        }
        "detach" => window.set_decorations(true),
        "state" => return Ok(serde_json::Value::Bool(maximized)),
        "minimize" => window.minimize(),
        "maximize" if maximized => window.unmaximize(),
        "maximize" => window.maximize(),
        "drag" => window.start_dragging(),
        "close" => window.close(),
        #[cfg(windows)]
        "layout" => platform::caption(&window, bounds),
        _ => return Err("Unknown window action".into()),
    }
    .map_err(|e| e.to_string())?;
    Ok(serde_json::Value::Null)
}

fn setup(window: &WebviewWindow) -> Result<(), Box<dyn std::error::Error>> {
    let mut software = false;
    let mut private = false;
    let mut file = None;
    for arg in std::env::args_os().skip(1) {
        if arg == "--software-gpu" {
            software = true;
        } else if web_engine::private_browser_argument(&arg)? {
            if private {
                return Err("Pass one private workspace at a time".into());
            }
            private = true;
        } else if file.is_none() {
            file = Some(PathBuf::from(arg));
        } else {
            return Err("Pass one local media file at a time".into());
        }
    }
    let surface = platform::create(window)?;
    #[cfg(any(target_os = "macos", target_os = "linux"))]
    let mut player = surface.attach(software)?;
    #[cfg(windows)]
    let mut player = NativePlayer::attach(surface, software)?;
    if let Ok(resources) = window.path().resource_dir() {
        player.set_mask_directory(resources.join("VideoMasks"));
    }
    PLAYBACK.with_borrow_mut(|state| {
        *state = Some(Playback {
            protected_content: false,
            player,
            #[cfg(target_os = "macos")]
            picture: None,
            #[cfg(target_os = "macos")]
            picture_capable_revision: None,
            #[cfg(target_os = "macos")]
            ended_picture: None,
            title: None,
            local_file: None,
            window_title: String::new(),
            deadline: None,
            expired_clock: None,
        })
    });
    if let Some(path) = file {
        open(&path)?;
    }
    window.show()?;
    Ok(())
}

#[tauri::command]
fn open_downloaded(
    webview: tauri::Webview,
    key: mediamanager_storage::offline::DownloadKey,
    expected: String,
) -> Result<(), String> {
    let (path, item) = mediamanager_storage::LibraryDatabase::with_store_sync(&webview, |store| {
        store.play_download(&key, &expected)
    })?;
    let path = mpv_path_string(&path)?;
    with_player(|state| {
        #[cfg(target_os = "macos")]
        platform::close_picture(state)?;
        state.player.open_at(&path, item.position, true)?;
        state.clear_authorization();
        state.protected_content = false;
        state.title = Some(item.title);
        state.local_file = None;
        Ok(())
    })
}

#[tauri::command]
async fn library_storage(
    webview: tauri::Webview,
    request: mediamanager_storage::LibraryStorageRequest,
) -> Result<serde_json::Value, String> {
    if webview.label() == "player"
        && let mediamanager_storage::LibraryStorageRequest::DeleteSlot { slot_id } = &request
    {
        webview.state::<offline::Transfers>().disconnect(slot_id);
    }
    mediamanager_storage::LibraryDatabase::execute(webview, request).await
}

#[tauri::command]
async fn library_http(
    webview: tauri::Webview,
    id: Option<String>,
    request: library_http::LibraryHttpRequest,
) -> Result<library_http::LibraryHttpReply, String> {
    library_http::LibraryHttp::execute(webview, id, request).await
}

#[derive(serde::Deserialize)]
#[serde(
    tag = "operation",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
enum ExtractionRequest {
    List,
    Cancel {
        id: String,
    },
    Extract {
        id: String,
        plugin_id: String,
        base: String,
        url: String,
    },
}

#[tauri::command]
async fn library_extractor(
    webview: tauri::Webview,
    request: ExtractionRequest,
) -> Result<serde_json::Value, String> {
    use mediamanager_plugin_policy::extractor::Extractors;
    if webview.label() != "player" {
        return Err("forbidden".into());
    }
    let registry = webview.state::<Extractors>();
    match request {
        ExtractionRequest::List => Ok(serde_json::json!(registry.available())),
        ExtractionRequest::Cancel { id } => {
            registry.cancel(&id);
            Ok(serde_json::Value::Null)
        }
        ExtractionRequest::Extract {
            id,
            plugin_id,
            base,
            url,
        } => {
            let job = registry.begin(id, &plugin_id, &base, &url)?;
            tauri::async_runtime::spawn_blocking(move || job.run())
                .await
                .map_err(|_| "request")?
                .map_err(str::to_owned)
        }
    }
}

fn main() {
    tauri::Builder::default()
        .register_uri_scheme_protocol("settings-frame", |_context, request| {
            settings_frame::serve(request)
        })
        .manage(mediamanager_storage::LibraryDatabase::default())
        .manage(library_http::LibraryHttp::default())
        .plugin(library_http::proxy_settings::startup())
        .manage(window_shutdown::Shutdown::default())
        .on_window_event(window_shutdown::window_event)
        .manage(offline::Transfers::default())
        .manage(script_http::Transfers::default())
        .manage(mediamanager_plugin_policy::extractor::Extractors::from_environment())
        .invoke_handler(tauri::generate_handler![
            web_engine::web_engine,
            script_http::web_script_http,
            library_storage,
            offline::library_offline,
            open_downloaded,
            library_http,
            library_http::cancel_library_http,
            library_http::get_web_proxy_support,
            library_http::library_assets::library_asset_open,
            library_http::library_assets::library_asset_read,
            library_http::proxy_settings::get_network_proxy,
            library_http::proxy_settings::set_network_proxy,
            library_http::library_socket::library_socket_open,
            library_http::library_socket::library_socket_send,
            library_http::library_socket::library_socket_close,
            library_http::certificate_prompts,
            library_http::certificate_decision,
            quality_network::quality_network,
            library_extractor,
            playback_status,
            #[cfg(target_os = "macos")]
            platform::picture_in_picture,
            playback_statistics,
            playback_tracks,
            playback_filter,
            timeline_preview,
            set_video_shaders,
            update_foreground_mask,
            playback_fingerprint,
            playback_comment_sidecar,
            select_playback_track,
            select_rendition,
            playback_level,
            playback_track_delay,
            load_remote_subtitle,
            subtitle_control,
            select_library_video,
            queue_music,
            load_library_audio,
            open_network,
            choose_file,
            set_paused,
            seek,
            stop,
            fullscreen,
            window_shutdown::watch_window_close,
            window_shutdown::finish_window_close,
            window_caption
        ])
        .setup(|app| {
            setup(
                &app.get_webview_window("player")
                    .ok_or("Missing player window")?,
            )
        })
        .build(tauri::generate_context!())
        .expect("Cannot build the MediaManager desktop player")
        .run(window_shutdown::run_event);
}
