#![cfg(any(target_os = "ios", target_os = "tvos"))]

use mediamanager_native_playback::{NativePlayer, TrackKind};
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
    let Some(player) = (unsafe { player.as_ref() }) else {
        return false;
    };
    if path.is_null() {
        return false;
    }
    let Ok(path) = (unsafe { CStr::from_ptr(path) }).to_str() else {
        return false;
    };
    report(player.0.open_at(path, seconds, paused))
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
pub unsafe extern "C" fn mm_ios_player_uses_videotoolbox(player: *mut IosPlayer) -> bool {
    let Some(player) = (unsafe { player.as_ref() }) else {
        return false;
    };
    player.0.hardware_decoder().as_deref() == Some("videotoolbox")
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
/// The caller owns a live handle and passes three null-terminated UTF-8 strings.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn mm_ios_player_add_remote_subtitle(
    player: *mut IosPlayer,
    revision: u64,
    url: *const c_char,
    title: *const c_char,
    language: *const c_char,
) -> u32 {
    let Some(player) = (unsafe { player.as_ref() }) else {
        return 0;
    };
    if url.is_null() || title.is_null() || language.is_null() {
        return 0;
    }
    let (Ok(url), Ok(title), Ok(language)) = (unsafe {
        (
            CStr::from_ptr(url).to_str(),
            CStr::from_ptr(title).to_str(),
            CStr::from_ptr(language).to_str(),
        )
    }) else {
        return 0;
    };
    player
        .0
        .load_subtitle(revision, url, title, language)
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
        json!({
            "trackRevision": state.track_revision,
            "buffering": state.buffering,
            "time": state.position.unwrap_or_default(), "duration": state.duration.unwrap_or_default(),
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
