#![cfg(target_os = "ios")]

use mediamanager_native_playback::NativePlayer;
use std::ffi::{CStr, c_char, c_void};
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
            eprintln!("Cannot attach the iOS Metal player: {error}");
            ptr::null_mut()
        }
    }
}

fn report(result: Result<(), String>) -> bool {
    if let Err(error) = result {
        eprintln!("iOS playback: {error}");
        return false;
    }
    true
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
/// Release a handle returned by mm_ios_player_create exactly once, after its last command.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn mm_ios_player_destroy(player: *mut IosPlayer) {
    if !player.is_null() {
        drop(unsafe { Box::from_raw(player) });
    }
}
