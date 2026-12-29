#![cfg(any(target_os = "ios", target_os = "tvos"))]

use mediamanager_native_playback::{NativePlayer, PlaybackOptions, TrackKind};
use serde_json::json;
use std::ffi::{CStr, CString, c_char, c_void};
use std::ptr::{self, NonNull};

#[link(name = "objc")]
unsafe extern "C" {
    fn objc_retain(object: *mut c_void) -> *mut c_void;
    fn objc_release(object: *mut c_void);
}

struct MetalLayer(NonNull<c_void>);

impl Drop for MetalLayer {
    fn drop(&mut self) {
        unsafe { objc_release(self.0.as_ptr()) };
    }
}

pub struct IosPlayer(NativePlayer<MetalLayer>);

/// # Safety
/// The caller supplies a valid null-terminated UTF-8 settings string.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn mm_ios_set_network_proxy(settings: *const c_char) -> bool {
    !settings.is_null()
        && unsafe { CStr::from_ptr(settings) }
            .to_str()
            .is_ok_and(mediamanager_outbound::configure_json)
}

#[unsafe(no_mangle)]
pub extern "C" fn mm_ios_system_network_proxy() -> bool {
    mediamanager_outbound::current().is_system()
}

/// This immutable string is owned by the process and must not be freed.
#[unsafe(no_mangle)]
pub extern "C" fn mm_ios_network_proxy_realm() -> *const c_char {
    static REALM: std::sync::OnceLock<CString> = std::sync::OnceLock::new();
    REALM
        .get_or_init(|| {
            CString::new(mediamanager_outbound::bridge_realm().unwrap_or_default())
                .unwrap_or_default()
        })
        .as_ptr()
}

/// This immutable string is owned by the process and must not be freed.
#[unsafe(no_mangle)]
pub extern "C" fn mm_ios_network_proxy_bridge() -> *const c_char {
    static BRIDGE: std::sync::OnceLock<CString> = std::sync::OnceLock::new();
    BRIDGE
        .get_or_init(|| {
            CString::new(mediamanager_outbound::bridge().unwrap_or_default()).unwrap_or_default()
        })
        .as_ptr()
}

/// # Safety
/// The caller supplies a CAMetalLayer on the main thread. The player retains it until destruction.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn mm_ios_player_create(
    layer: *mut c_void,
    allow_software: bool,
) -> *mut IosPlayer {
    let Some(layer) = NonNull::new(layer) else {
        return ptr::null_mut();
    };
    unsafe { objc_retain(layer.as_ptr()) };
    match unsafe { NativePlayer::attach_metal(MetalLayer(layer), layer, allow_software) } {
        Ok(player) => Box::into_raw(Box::new(IosPlayer(player))),
        Err(error) => {
            eprintln!("Cannot attach the Metal player: {error}");
            ptr::null_mut()
        }
    }
}

/// # Safety
/// Called on the main thread with a live handle and a UTF-8 path inside the host app bundle.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn mm_ios_player_set_mask_directory(
    player: *mut IosPlayer,
    path: *const c_char,
) {
    let Some(player) = (unsafe { player.as_mut() }) else {
        return;
    };
    if !path.is_null() {
        if let Ok(path) = (unsafe { CStr::from_ptr(path) }).to_str() {
            player.0.set_mask_directory(path.into());
        }
    }
}

fn report(result: Result<(), String>) -> bool {
    if let Err(error) = result {
        eprintln!("Apple playback: {error}");
        return false;
    }
    true
}

/// # Safety
/// The caller owns the player and retains a supplied AVSampleBufferDisplayLayer until switching back.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn mm_ios_player_set_sample_output(
    player: *mut IosPlayer,
    layer: *mut c_void,
) -> bool {
    let Some(player) = (unsafe { player.as_ref() }) else {
        return false;
    };
    report(unsafe { player.0.set_apple_sample_output(NonNull::new(layer)) })
}

/// # Safety
/// The handle must be live and the path must be a null-terminated UTF-8 string.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn mm_ios_player_open(
    player: *mut IosPlayer,
    path: *const c_char,
    seconds: f64,
    paused: bool,
) -> bool {
    unsafe {
        mm_ios_player_open_media(
            player,
            path,
            seconds,
            paused,
            false,
            c"".as_ptr(),
            c"".as_ptr(),
            c"".as_ptr(),
        )
    }
}

/// # Safety
/// The handle and all nul-terminated UTF-8 strings remain valid throughout the call.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn mm_ios_player_open_media(
    player: *mut IosPlayer,
    path: *const c_char,
    seconds: f64,
    paused: bool,
    protected: bool,
    referrer: *const c_char,
    source_plugin_id: *const c_char,
    local_recovery: *const c_char,
) -> bool {
    let Some(player) = (unsafe { player.as_ref() }) else {
        return false;
    };
    if path.is_null()
        || referrer.is_null()
        || source_plugin_id.is_null()
        || local_recovery.is_null()
    {
        return false;
    }
    let Ok(path) = (unsafe { CStr::from_ptr(path) }).to_str() else {
        return false;
    };
    let Ok(origin) = (unsafe { CStr::from_ptr(referrer) }).to_str() else {
        return false;
    };
    let Ok(plugin_id) = (unsafe { CStr::from_ptr(source_plugin_id) }).to_str() else {
        return false;
    };
    let Ok(recovery) = (unsafe { CStr::from_ptr(local_recovery) }).to_str() else {
        return false;
    };
    report(player.0.open_at_with_options(
        path,
        seconds,
        paused,
        None,
        None,
        PlaybackOptions {
            protected,
            media_referrer: Some(origin.to_owned()),
            source_plugin_id: Some(plugin_id.to_owned()),
            local_recovery: Some(recovery.to_owned()),
            ..Default::default()
        },
    ))
}

/// # Safety
/// The caller must own a live handle and serialize playback commands.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn mm_ios_player_seek(player: *mut IosPlayer, seconds: f64) -> bool {
    let Some(player) = (unsafe { player.as_ref() }) else {
        return false;
    };
    report(player.0.seek(seconds))
}

/// Return 1 when applied, 0 for an obsolete entry and -1 for a player error.
///
/// # Safety
/// The caller must own a live handle and serialize playback commands.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn mm_ios_player_seek_track(
    player: *mut IosPlayer,
    revision: u64,
    seconds: f64,
) -> i32 {
    let Some(player) = (unsafe { player.as_ref() }) else {
        return -1;
    };
    match player.0.seek_on_track(revision, seconds) {
        Ok(true) => 1,
        Ok(false) => 0,
        Err(error) => {
            report(Err(error));
            -1
        }
    }
}

/// # Safety
/// The caller must own a live handle and serialize playback commands.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn mm_ios_player_set_paused(player: *mut IosPlayer, paused: bool) -> bool {
    let Some(player) = (unsafe { player.as_ref() }) else {
        return false;
    };
    report(player.0.set_paused(paused))
}

/// # Safety
/// The caller owns a live handle and releases the returned JSON with mm_ios_player_free_string.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn mm_ios_player_tracks(player: *mut IosPlayer) -> *mut c_char {
    let Some(player) = (unsafe { player.as_ref() }) else {
        return ptr::null_mut();
    };
    CString::new(json!(player.0.tracks()).to_string()).map_or(ptr::null_mut(), CString::into_raw)
}

/// # Safety
/// The caller owns a live handle and serializes access on the playback thread.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn mm_ios_player_can_output_samples(player: *mut IosPlayer) -> bool {
    let Some(player) = (unsafe { player.as_ref() }) else {
        return false;
    };
    player.0.can_output_apple_samples()
}

/// # Safety
/// The caller must own a live handle and serialize playback commands.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn mm_ios_player_select_rendition(
    player: *mut IosPlayer,
    revision: u64,
    id: u32,
) -> bool {
    let Some(player) = (unsafe { player.as_ref() }) else {
        return false;
    };
    report(player.0.select_rendition(revision, id))
}

/// # Safety
/// The caller must own a live handle and serialize playback commands.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn mm_ios_player_select_track(
    player: *mut IosPlayer,
    revision: u64,
    subtitle: bool,
    id: u32,
) -> bool {
    let Some(player) = (unsafe { player.as_ref() }) else {
        return false;
    };
    let kind = if subtitle {
        TrackKind::Subtitle
    } else {
        TrackKind::Audio
    };
    report(player.0.select_track(revision, kind, id))
}

/// # Safety
/// The caller serializes access to the live player and supplies a nul-terminated URL.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn mm_ios_player_library_video(
    player: *mut IosPlayer,
    revision: u64,
    url: *const c_char,
) -> bool {
    let Some(player) = (unsafe { player.as_ref() }) else {
        return false;
    };
    if url.is_null() {
        return false;
    }
    let Ok(url) = (unsafe { CStr::from_ptr(url) }).to_str() else {
        return false;
    };
    report(player.0.select_library_video(revision, url))
}

/// # Safety
/// The caller serializes access to the live player and supplies a nul-terminated URL and plugin ID.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn mm_ios_player_music_queue(
    player: *mut IosPlayer,
    revision: u64,
    url: *const c_char,
    gain_db: f64,
    source_plugin_id: *const c_char,
) -> bool {
    let Some(player) = (unsafe { player.as_ref() }) else {
        return false;
    };
    if url.is_null() || source_plugin_id.is_null() {
        return false;
    }
    let Ok(url) = (unsafe { CStr::from_ptr(url) }).to_str() else {
        return false;
    };
    let Ok(plugin_id) = (unsafe { CStr::from_ptr(source_plugin_id) }).to_str() else {
        return false;
    };
    report(player.0.queue_music(revision, url, gain_db, plugin_id))
}

/// # Safety
/// The caller serializes access to the live player and supplies a nul-terminated URL.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn mm_ios_player_library_audio(
    player: *mut IosPlayer,
    revision: u64,
    url: *const c_char,
) -> *mut c_char {
    let Some(player) = (unsafe { player.as_ref() }) else {
        return ptr::null_mut();
    };
    if url.is_null() {
        return ptr::null_mut();
    }
    let Ok(url) = (unsafe { CStr::from_ptr(url) }).to_str() else {
        return ptr::null_mut();
    };
    player
        .0
        .load_library_audio(revision, url)
        .ok()
        .and_then(|ids| CString::new(ids).ok())
        .map_or(ptr::null_mut(), CString::into_raw)
}

/// # Safety
/// The caller serializes access to the live player and supplies a nul-terminated request.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn mm_ios_playback_filter(
    player: *mut IosPlayer,
    revision: u64,
    request: *const c_char,
) -> *mut c_char {
    unsafe { playback_request(player, revision, request, false) }
}

/// # Safety
/// The caller serializes access to the live player and supplies a nul-terminated request.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn mm_ios_timeline_preview(
    player: *mut IosPlayer,
    revision: u64,
    request: *const c_char,
) -> *mut c_char {
    unsafe { playback_request(player, revision, request, true) }
}

unsafe fn playback_request(
    player: *mut IosPlayer,
    revision: u64,
    request: *const c_char,
    preview: bool,
) -> *mut c_char {
    let Some(player) = (unsafe { player.as_ref() }) else {
        return ptr::null_mut();
    };
    if request.is_null() {
        return ptr::null_mut();
    }
    let Ok(data) = (unsafe { CStr::from_ptr(request) }).to_str() else {
        return ptr::null_mut();
    };
    let response = if preview {
        player.0.timeline_preview(revision, data)
    } else {
        player.0.playback_filter(revision, data)
    };
    match response {
        Ok(reply) => CString::new(reply).map_or(ptr::null_mut(), CString::into_raw),
        Err(error) => {
            eprintln!("Apple playback: {error}");
            ptr::null_mut()
        }
    }
}

/// # Safety
/// The caller owns a live player and nul-terminated UTF-8 selection.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn mm_ios_player_update_foreground_mask(
    player: *mut IosPlayer,
    revision: u64,
    update: *const c_char,
) -> bool {
    let Some(player) = (unsafe { player.as_ref() }) else {
        return false;
    };
    if update.is_null() {
        return false;
    }
    let Ok(data) = (unsafe { CStr::from_ptr(update) }).to_str() else {
        return false;
    };
    report(player.0.update_foreground_mask(revision, data))
}

/// # Safety
/// The caller must own a live handle and serialize playback commands.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn mm_ios_player_set_video_shaders(
    player: *mut IosPlayer,
    revision: u64,
    selection: *const c_char,
    cache: *const c_char,
) -> bool {
    let Some(player) = (unsafe { player.as_ref() }) else {
        return false;
    };
    if selection.is_null() || cache.is_null() {
        return false;
    }
    let (Ok(selection), Ok(cache)) = (
        unsafe { CStr::from_ptr(selection) }.to_str(),
        unsafe { CStr::from_ptr(cache) }.to_str(),
    ) else {
        return false;
    };
    report(
        player
            .0
            .set_video_shaders(revision, selection, std::path::Path::new(cache)),
    )
}

/// # Safety
/// Pass a live handle and a null-terminated key. Serialize calls with playback commands.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn mm_ios_player_set_level(
    player: *mut IosPlayer,
    revision: u64,
    key: *const c_char,
    value: f64,
) -> bool {
    let Some(player) = (unsafe { player.as_ref() }) else {
        return false;
    };
    let Ok(key) = (unsafe { CStr::from_ptr(key) }).to_str() else {
        return false;
    };
    report(player.0.set_playback_level(revision, key, value))
}

/// # Safety
/// The caller must own a live handle and serialize playback commands.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn mm_ios_player_track_delay(
    player: *mut IosPlayer,
    revision: u64,
    subtitle: bool,
    milliseconds: f64,
) -> bool {
    let Some(player) = (unsafe { player.as_ref() }) else {
        return false;
    };
    let kind = if subtitle {
        TrackKind::Subtitle
    } else {
        TrackKind::Audio
    };
    report(player.0.set_track_delay(revision, kind, milliseconds))
}

/// # Safety
/// The caller owns a live handle and a null-terminated UTF-8 request for this call.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn mm_ios_player_subtitle_control(
    player: *mut IosPlayer,
    revision: u64,
    request: *const c_char,
) -> i32 {
    let Some(player) = (unsafe { player.as_ref() }) else {
        return -1;
    };
    if request.is_null() {
        return -1;
    }
    let Ok(request) = (unsafe { CStr::from_ptr(request) }.to_str()) else {
        return -1;
    };
    player
        .0
        .subtitle_control(revision, request)
        .ok()
        .and_then(|id| i32::try_from(id).ok())
        .unwrap_or(-1)
}

/// # Safety
/// The caller owns a live handle and passes three null-terminated UTF-8 strings.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn mm_ios_player_add_remote_subtitle(
    player: *mut IosPlayer,
    revision: u64,
    source: *const c_char,
    title: *const c_char,
    language: *const c_char,
) -> u32 {
    let Some(player) = (unsafe { player.as_ref() }) else {
        return 0;
    };
    if source.is_null() || title.is_null() || language.is_null() {
        return 0;
    }
    let (Ok(source), Ok(title), Ok(language)) = (unsafe {
        (
            CStr::from_ptr(source).to_str(),
            CStr::from_ptr(title).to_str(),
            CStr::from_ptr(language).to_str(),
        )
    }) else {
        return 0;
    };
    player
        .0
        .load_subtitle(revision, source, title, language)
        .unwrap_or_default()
}

/// # Safety
/// The caller serializes access and releases the returned JSON with mm_ios_player_free_string.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn mm_ios_player_snapshot(
    player: *mut IosPlayer,
    statistics: bool,
) -> *mut c_char {
    let Some(player) = (unsafe { player.as_mut() }) else {
        return ptr::null_mut();
    };
    let result = if let Some(error) = player.0.take_error() {
        json!({ "error": error })
    } else if statistics {
        json!(player.0.statistics())
    } else {
        let state = player.0.status();
        let time = state.position.filter(|v| v.is_finite() && *v >= 0.0);
        json!({
            "trackRevision": state.track_revision,
            "subtitleCollision": state.subtitle_collision,
            "subtitleRows": state.subtitle_rows,
            "levels": state.levels,
            "displayAspect": state.display_aspect,
            "musicFrom": state.music_from,
            "videoMaskProviders": state.video_mask_providers,
            "playbackFilters": state.playback_filters,
            "videoShaderAvailable": state.video_shader_available,
            "buffering": state.buffering,
            "time": time.unwrap_or_default(), "timeAvailable": time.is_some(),
            "duration": state.duration.unwrap_or_default(),
            "seekable": state.seekable,
            "paused": state.paused, "ended": state.ended,
        })
    };
    CString::new(result.to_string()).map_or(ptr::null_mut(), CString::into_raw)
}

/// # Safety
/// Release a JSON string returned by this bridge exactly once.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn mm_ios_player_free_string(value: *mut c_char) {
    if !value.is_null() {
        drop(unsafe { CString::from_raw(value) });
    }
}

/// # Safety
/// Release a handle returned by mm_ios_player_create exactly once, after its last command.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn mm_ios_player_destroy(player: *mut IosPlayer) {
    if !player.is_null() {
        drop(unsafe { Box::from_raw(player) });
    }
}
