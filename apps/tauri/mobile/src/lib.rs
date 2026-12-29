#![cfg(any(target_os = "android", target_os = "ios"))]

#[path = "../../playback/library_http.rs"]
mod library_http;
#[path = "../../playback/network.rs"]
mod network;
#[path = "../../playback/offline.rs"]
mod offline;
#[path = "../../web-policy/script_http.rs"]
mod script_http;
#[path = "../../playback/settings_frame.rs"]
mod settings_frame;

#[cfg(target_os = "android")]
mod web_filters;

use network::{NetworkMedia, RemoteSubtitle};
use serde_json::{Value, json};
use tauri::{Manager, Webview, Wry, plugin::PluginHandle};

// The linked Swift plugin calls this crate's exported playback functions.
#[cfg(target_os = "ios")]
extern crate mediamanager_ios as _;

#[cfg(target_os = "ios")]
tauri::ios_plugin_binding!(init_plugin_mediamanager_playback);

#[cfg(target_os = "ios")]
pub(crate) async fn refresh_web_proxy(webview: &tauri::Webview) -> Result<(), String> {
    unsafe extern "C" {
        fn mm_ios_refresh_web_proxy() -> bool;
    }
    let (send, receive) = tokio::sync::oneshot::channel();
    webview
        .run_on_main_thread(move || {
            let _ = send.send(unsafe { mm_ios_refresh_web_proxy() });
        })
        .map_err(|_| "Cannot update browser proxy")?;
    if receive.await.unwrap_or(false) {
        Ok(())
    } else {
        Err("Cannot update browser proxy".into())
    }
}

#[cfg(target_os = "android")]
pub(crate) async fn refresh_web_proxy(webview: &tauri::Webview) -> Result<(), String> {
    call(webview.clone(), "refreshWebProxy", json!({}))
        .await
        .map(|_| ())
        .map_err(|_| "Cannot update browser proxy".into())
}

async fn call(webview: Webview, name: &str, args: Value) -> Result<Value, String> {
    webview
        .state::<PluginHandle<Wry>>()
        .run_mobile_plugin_with_webview_async(&webview, name, args)
        .await
        .map_err(|error| error.to_string())
}

#[tauri::command]
async fn host_navigation(
    webview: Webview,
    enabled: bool,
    light: bool,
    hidden: bool,
    rtl: bool,
    locale: Option<String>,
    edge_locked: Option<bool>,
    orientation: Option<String>,
    brightness: Option<u8>,
) -> Result<Value, String> {
    if webview.label() != "player" {
        return Err("Player window required".into());
    }
    call(
        webview,
        "hostNavigation",
        json!({ "enabled": enabled, "light": light, "hidden": hidden, "rtl": rtl, "locale": locale,
            "edgeLocked": edge_locked.unwrap_or(false), "orientation": orientation, "brightness": brightness.filter(|v| *v <= 100) }),
    )
    .await
}

#[derive(serde::Deserialize, serde::Serialize)]
struct VideoBounds {
    x: i32,
    y: i32,
    width: u32,
    height: u32,
}

#[tauri::command]
async fn playback_viewport(webview: Webview, bounds: Option<VideoBounds>) -> Result<Value, String> {
    if webview.label() != "player" {
        return Err("Player window required".into());
    }
    if bounds.as_ref().is_some_and(|rect| {
        !(1..=32768).contains(&rect.width) || !(1..=32768).contains(&rect.height)
    }) {
        return Err("Invalid playback viewport".into());
    }
    call(webview, "playbackViewport", json!({ "bounds": bounds })).await
}

#[tauri::command]
async fn web_engine(webview: Webview, request: Value) -> Result<Value, String> {
    if webview.label() != "player" {
        return Err("Web stage unavailable".into());
    }
    let mut request = request;
    if matches!(request["operation"].as_str(), Some("begin" | "shutdown")) {
        script_http::reset(&webview).await;
    }
    #[cfg(target_os = "android")]
    if matches!(request["operation"].as_str(), Some("begin" | "shutdown")) {
        request["filterOwner"] = json!(web_filters::reset());
    }
    if request["operation"] == "setFilterRules" {
        let Value::String(source) = request["text"].take() else {
            return Err("Missing subscription".into());
        };
        #[cfg(target_os = "ios")]
        {
            let rules = tauri::async_runtime::spawn_blocking(move || {
                mediamanager_web_policy::webkit(source)
            })
            .await
            .map_err(|e| e.to_string())??;
            request =
                json!({"operation":"setFilterRules","compiled":rules.json,"ruleCount":rules.count});
        }
        #[cfg(target_os = "android")]
        {
            return web_filters::install(webview, source).await;
        }
    }
    let transfers = request["operation"] == "downloads";
    let mut reply = call(webview, "webEngine", request).await?;
    if transfers {
        if !reply["items"].is_array() {
            return Err("Invalid transfer list".into());
        }
        return Ok(reply["items"].take());
    }
    Ok(reply)
}

#[tauri::command]
async fn choose_file(webview: Webview, audio_only: Option<bool>) -> Result<Value, String> {
    call(
        webview,
        "chooseFile",
        json!({ "audioOnly": audio_only.unwrap_or(false) }),
    )
    .await
}

#[tauri::command]
async fn open_network(webview: Webview, media: NetworkMedia) -> Result<Value, String> {
    if webview.label() != "player" {
        return Err("Network media requires the player window".into());
    }
    let url = media.validate()?;
    call(webview, "openNetwork", json!({
        "url": url.as_str(), "title": media.title, "seconds": media.seconds, "paused": media.paused, "protectedContent": media.protected_content,
        "headsetMovie": media.headset_movie, "expiresAtMs": media.expires_at_ms,
        "mediaReferrer": media.media_referrer.unwrap_or_default(),
        "sourcePluginId": media.source_plugin_id.unwrap_or_default(),
        "localRecovery": media.local_recovery.unwrap_or_default(),
    })).await
}

#[tauri::command]
async fn renew_headset_stream(
    webview: Webview,
    session_id: String,
    previous: u64,
    expires_at_ms: u64,
    url: String,
    subtitle_source: Option<String>,
    secondary_subtitle_source: Option<String>,
) -> Result<Value, String> {
    if webview.label() != "player" {
        return Err("Player window required".into());
    }
    if session_id.is_empty() || expires_at_ms <= previous || expires_at_ms > 9_007_199_254_740_991 {
        return Err("Invalid headset renewal".into());
    }
    let url = network::media_url(&url)?;
    for source in [&subtitle_source, &secondary_subtitle_source]
        .into_iter()
        .flatten()
    {
        network::SubtitleSource::parse(source, Some(&url))?;
    }
    call(
        webview,
        "renewHeadsetStream",
        json!({ "sessionId": session_id, "previous": previous, "expiresAtMs": expires_at_ms,
            "url": url.as_str(), "subtitleSource": subtitle_source, "secondarySubtitleSource": secondary_subtitle_source }),
    )
    .await
}

#[tauri::command]
async fn quality_network(webview: Webview) -> Result<Value, String> {
    if webview.label() != "player" {
        return Err("Player window required".into());
    }
    call(webview, "qualityNetwork", json!({})).await
}

#[tauri::command]
async fn playback_status(webview: Webview, mounted_controls: Option<u64>) -> Result<Value, String> {
    let args = match mounted_controls {
        Some(revision) if webview.label() == "player" => json!({ "mountedControls": revision }),
        _ => json!({}),
    };
    call(webview, "status", args).await
}

#[tauri::command]
async fn playback_statistics(webview: Webview) -> Result<Value, String> {
    call(webview, "statistics", json!({})).await
}

#[tauri::command]
async fn update_foreground_mask(
    webview: Webview,
    revision: u64,
    update: String,
) -> Result<Value, String> {
    if webview.label() != "player" {
        return Err("Player window required".into());
    }
    call(
        webview,
        "updateForegroundMask",
        json!({ "revision": revision, "update": update }),
    )
    .await
}

#[tauri::command]
async fn set_video_shaders(
    webview: Webview,
    revision: u64,
    selection: String,
) -> Result<Value, String> {
    if webview.label() != "player" {
        return Err("Player window required".into());
    }
    call(
        webview,
        "setVideoShaders",
        json!({ "revision": revision, "selection": selection }),
    )
    .await
}

#[tauri::command]
async fn playback_filter(
    webview: Webview,
    revision: u64,
    request: String,
) -> Result<String, String> {
    playback_request(webview, revision, request, "playbackFilter").await
}

#[tauri::command]
async fn timeline_preview(
    webview: Webview,
    revision: u64,
    request: String,
) -> Result<String, String> {
    playback_request(webview, revision, request, "timelinePreview").await
}

async fn playback_request(
    webview: Webview,
    revision: u64,
    request: String,
    operation: &'static str,
) -> Result<String, String> {
    if webview.label() != "player" {
        return Err("Player window required".into());
    }
    let reply = call(
        webview,
        operation,
        json!({ "revision": revision, "request": request }),
    )
    .await?;
    reply["value"]
        .as_str()
        .map(str::to_owned)
        .ok_or_else(|| "Invalid playback reply".into())
}

#[tauri::command]
async fn playback_tracks(webview: Webview) -> Result<Value, String> {
    call(webview, "tracks", json!({})).await
}

#[tauri::command]
async fn playback_fingerprint(webview: Webview, revision: u64) -> Result<Value, String> {
    if webview.label() != "player" {
        return Err("Local media requires the player window".into());
    }
    call(webview, "fingerprint", json!({ "revision": revision })).await
}

#[tauri::command]
async fn select_rendition(webview: Webview, revision: u64, id: u32) -> Result<Value, String> {
    call(
        webview,
        "selectRendition",
        json!({ "revision": revision, "id": id }),
    )
    .await
}

#[tauri::command]
async fn select_playback_track(
    webview: Webview,
    revision: u64,
    kind: String,
    id: u32,
) -> Result<Value, String> {
    let subtitle = is_subtitle(&kind)?;
    call(
        webview,
        "selectTrack",
        json!({ "revision": revision, "subtitle": subtitle, "id": id }),
    )
    .await
}

fn is_subtitle(kind: &str) -> Result<bool, String> {
    match kind {
        "audio" => Ok(false),
        "subtitle" => Ok(true),
        _ => Err("Unknown playback track type".into()),
    }
}

#[tauri::command]
async fn playback_level(
    webview: Webview,
    revision: u64,
    key: String,
    value: f64,
) -> Result<Value, String> {
    call(
        webview,
        "playbackLevel",
        json!({ "revision": revision, "key": key, "value": value }),
    )
    .await
}

#[tauri::command]
async fn playback_track_delay(
    webview: Webview,
    revision: u64,
    kind: String,
    milliseconds: f64,
) -> Result<Value, String> {
    call(webview, "trackDelay", json!({ "revision": revision, "subtitle": is_subtitle(&kind)?, "milliseconds": milliseconds })).await
}

#[tauri::command]
async fn select_library_video(
    webview: Webview,
    revision: u64,
    url: String,
) -> Result<Value, String> {
    if webview.label() != "player" {
        return Err("Player window required".into());
    }
    call(
        webview,
        "selectLibraryVideo",
        json!({ "revision": revision, "url": url }),
    )
    .await
}

#[tauri::command]
async fn queue_music(
    webview: Webview,
    revision: u64,
    url: String,
    gain_db: f64,
    source_plugin_id: Option<String>,
) -> Result<Value, String> {
    if webview.label() != "player" {
        return Err("Player window required".into());
    }
    call(
        webview,
        "queueMusic",
        json!({ "revision": revision, "url": url, "gainDb": gain_db,
            "sourcePluginId": source_plugin_id.unwrap_or_default() }),
    )
    .await
}

#[tauri::command]
async fn load_library_audio(
    webview: Webview,
    revision: u64,
    url: String,
) -> Result<String, String> {
    if webview.label() != "player" {
        return Err("Player window required".into());
    }
    let reply = call(
        webview,
        "loadLibraryAudio",
        json!({ "revision": revision, "url": url }),
    )
    .await?;
    reply["value"]
        .as_str()
        .map(str::to_owned)
        .ok_or("Invalid library audio reply".into())
}

#[tauri::command]
async fn subtitle_control(webview: Webview, revision: u64, request: String) -> Result<u32, String> {
    if webview.label() != "player" {
        return Err("Subtitles require the player window".into());
    }
    let reply = call(
        webview,
        "subtitleControl",
        json!({ "revision": revision, "request": request }),
    )
    .await?;
    serde_json::from_value(reply.get("id").cloned().unwrap_or_default())
        .map_err(|error| error.to_string())
}

#[tauri::command]
async fn load_remote_subtitle(webview: Webview, subtitle: RemoteSubtitle) -> Result<u32, String> {
    if webview.label() != "player" {
        return Err("Subtitles require the player window".into());
    }
    network::SubtitleSource::parse(&subtitle.source, None)?;
    let reply = call(
        webview,
        "loadRemoteSubtitle",
        json!({ "revision": subtitle.revision,
            "source": subtitle.source, "title": subtitle.title, "language": subtitle.language,
        }),
    )
    .await?;
    serde_json::from_value(reply.get("id").cloned().unwrap_or_default())
        .map_err(|error| error.to_string())
}

#[tauri::command]
async fn set_paused(webview: Webview, paused: bool) -> Result<Value, String> {
    call(webview, "setPaused", json!({ "paused": paused })).await
}

#[tauri::command]
async fn save_headset_layout(
    webview: Webview,
    session_id: Option<String>,
    document_revision: u64,
    layout: Option<Value>,
) -> Result<Value, String> {
    if webview.label() != "player" {
        return Err("Player window required".into());
    }
    call(
        webview,
        "saveHeadsetLayout",
        json!({ "documentRevision": document_revision, "sessionId": session_id, "layout": layout }),
    )
    .await
}

#[tauri::command]
async fn enter_immersive(
    webview: Webview,
    session_id: Option<String>,
    document_revision: Option<u64>,
    projection: String,
    packing: String,
    swap_eyes: bool,
    width_metres: f64,
    distance_metres: f64,
    arc_degrees: f64,
    lens_degrees: Option<f64>,
    lens_model: Option<String>,
    convergence_degrees: Option<f64>,
    subtitle_distance_metres: Option<f64>,
    surroundings: Option<bool>,
    control_labels: Option<Value>,
    depth: Option<Value>,
) -> Result<Value, String> {
    if webview.label() != "player" {
        return Err("Player window required".into());
    }
    call(
        webview,
        "enterImmersive",
        json!({
            "sessionId": session_id, "documentRevision": document_revision,
            "projection": projection, "packing": packing, "swapEyes": swap_eyes,
            "widthMetres": width_metres, "distanceMetres": distance_metres, "arcDegrees": arc_degrees,
            "convergenceDegrees": convergence_degrees.unwrap_or(0.0), "subtitleDistanceMetres": subtitle_distance_metres,
            "lensDegrees": lens_degrees.unwrap_or(180.0), "surroundings": surroundings.unwrap_or(false),
            "lensModel": lens_model.as_deref().unwrap_or("equidistant"),
            "depth": depth, "controlLabels": control_labels
        }),
    )
    .await
}

#[tauri::command]
async fn seek(webview: Webview, seconds: f64) -> Result<Value, String> {
    call(webview, "seek", json!({ "seconds": seconds })).await
}

#[tauri::command]
async fn fullscreen(webview: Webview, enabled: bool) -> Result<Value, String> {
    call(webview, "fullscreen", json!({ "enabled": enabled })).await
}

#[tauri::command]
async fn picture_in_picture(
    webview: Webview,
    revision: u64,
    exit: bool,
    live: bool,
) -> Result<Value, String> {
    if webview.label() != "player" {
        return Err("Player window required".into());
    }
    if revision == 0 || !cfg!(target_os = "ios") {
        return Err("Picture in Picture is unavailable".into());
    }
    call(
        webview,
        "pictureInPicture",
        json!({ "revision": revision, "exit": exit, "live": live }),
    )
    .await
}

#[tauri::command]
async fn stop(webview: Webview) -> Result<Value, String> {
    call(webview, "stop", json!({})).await
}

#[tauri::command]
async fn open_downloaded(
    webview: Webview,
    key: mediamanager_storage::offline::DownloadKey,
    expected: String,
) -> Result<Value, String> {
    let (path, item) =
        mediamanager_storage::LibraryDatabase::with_store(webview.clone(), move |store| {
            store.play_download(&key, &expected)
        })
        .await?;
    let path = path.to_str().ok_or("missing")?;
    // The local path is resolved from the ready manifest and passed only to the native playback plugin.
    call(
        webview,
        "openNetwork",
        json!({ "url":path,"title":item.title,"seconds":item.position,"paused":true,
        "protectedContent":false,"mediaReferrer":"","sourcePluginId":"" }),
    )
    .await
}

#[tauri::command]
async fn library_storage(
    webview: Webview,
    request: mediamanager_storage::LibraryStorageRequest,
) -> Result<Value, String> {
    if webview.label() == "player"
        && let mediamanager_storage::LibraryStorageRequest::DeleteSlot { slot_id } = &request
    {
        webview.state::<offline::Transfers>().disconnect(slot_id);
    }
    mediamanager_storage::LibraryDatabase::execute(webview, request).await
}

#[tauri::command]
async fn library_http(
    webview: Webview,
    id: Option<String>,
    request: library_http::LibraryHttpRequest,
) -> Result<library_http::LibraryHttpReply, String> {
    library_http::LibraryHttp::execute(webview, id, request).await
}

#[tauri::mobile_entry_point]
pub fn run() {
    let playback = tauri::plugin::Builder::<Wry>::new("playback")
        .setup(|app, api| {
            #[cfg(target_os = "android")]
            app.manage(api.register_android_plugin("dev.mediamanager.playback", "PlaybackPlugin")?);
            #[cfg(target_os = "ios")]
            app.manage(api.register_ios_plugin(init_plugin_mediamanager_playback)?);
            Ok(())
        })
        .build();
    tauri::Builder::default()
        .register_uri_scheme_protocol("settings-frame", |_context, request| {
            settings_frame::serve(request)
        })
        .manage(mediamanager_storage::LibraryDatabase::default())
        .manage(library_http::LibraryHttp::default())
        .plugin(library_http::proxy_settings::startup())
        .on_window_event(library_http::window_event)
        .manage(offline::Transfers::default())
        .manage(script_http::Transfers::default())
        .plugin(playback)
        .invoke_handler(tauri::generate_handler![
            host_navigation,
            playback_viewport,
            web_engine,
            script_http::web_script_http,
            library_storage,
            offline::library_offline,
            open_downloaded,
            quality_network,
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
            choose_file,
            open_network,
            renew_headset_stream,
            playback_status,
            playback_statistics,
            playback_tracks,
            playback_filter,
            timeline_preview,
            set_video_shaders,
            update_foreground_mask,
            playback_fingerprint,
            select_playback_track,
            select_rendition,
            playback_level,
            playback_track_delay,
            load_remote_subtitle,
            subtitle_control,
            select_library_video,
            queue_music,
            load_library_audio,
            save_headset_layout,
            enter_immersive,
            set_paused,
            seek,
            fullscreen,
            picture_in_picture,
            stop
        ])
        .run(tauri::generate_context!())
        .expect("Cannot start the mobile player");
}
