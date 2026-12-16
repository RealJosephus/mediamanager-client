use super::PLAYBACK;
use super::web_engine::Placement;
use mediamanager_native_playback::NativePlayer;
use std::ffi::{CStr, c_char, c_void};
use std::os::unix::ffi::OsStrExt;
use std::path::PathBuf;
use std::ptr::NonNull;
use tauri::{WebviewWindow, WindowEvent};

unsafe extern "C" {
    fn mm_metal_create(parent: *mut c_void) -> *mut c_void;
    fn mm_metal_layer(view: *mut c_void) -> *mut c_void;
    fn mm_metal_prepare_fullscreen(view: *mut c_void);
    fn mm_metal_place(view: *mut c_void, rects: *const i32);
    fn mm_metal_destroy(view: *mut c_void);
    fn mm_pick_file(audio_only: bool) -> *mut c_char;
    fn free(pointer: *mut c_void);
}

pub(super) struct Surface(NonNull<c_void>);

impl Surface {
    pub(super) fn prepare_fullscreen(&self) {
        unsafe { mm_metal_prepare_fullscreen(self.0.as_ptr()) }
    }

    pub(super) fn supports_inline(&self) -> bool {
        true
    }

    pub(super) fn present(&self, placement: Option<Placement>) {
        let rects = placement.map(|p| {
            let video = p.video;
            let clip = p
                .clip(p.viewport.right, p.viewport.bottom)
                .unwrap_or_default();
            [
                video.left,
                video.top,
                video.right - video.left,
                video.bottom - video.top,
                clip.left,
                clip.top,
                clip.right - clip.left,
                clip.bottom - clip.top,
            ]
        });
        unsafe {
            mm_metal_place(
                self.0.as_ptr(),
                rects.as_ref().map_or(std::ptr::null(), |r| r.as_ptr()),
            );
        }
    }

    pub(super) fn attach(self, software: bool) -> Result<NativePlayer<Self>, String> {
        let layer = NonNull::new(unsafe { mm_metal_layer(self.0.as_ptr()) })
            .ok_or("Cannot create the video layer")?;
        // The retained NSView owns this layer until mpv has joined its rendering thread.
        unsafe { NativePlayer::attach_metal(self, layer, software) }
    }
}

impl Drop for Surface {
    fn drop(&mut self) {
        unsafe { mm_metal_destroy(self.0.as_ptr()) }
    }
}

pub(super) fn create(window: &WebviewWindow) -> Result<Surface, Box<dyn std::error::Error>> {
    let view = NonNull::new(unsafe { mm_metal_create(window.ns_view()?) })
        .ok_or("Cannot attach a Metal video view")?;
    window.on_window_event(|event| {
        if matches!(event, WindowEvent::Destroyed) {
            PLAYBACK.with_borrow_mut(|state| {
                state.take();
            });
        }
    });
    Ok(Surface(view))
}

pub(super) fn pick(_: &WebviewWindow, audio_only: bool) -> Result<Option<PathBuf>, String> {
    let Some(path) = NonNull::new(unsafe { mm_pick_file(audio_only) }) else {
        return Ok(None);
    };
    let bytes = unsafe { CStr::from_ptr(path.as_ptr()) }.to_bytes();
    let selected = PathBuf::from(std::ffi::OsStr::from_bytes(bytes));
    unsafe { free(path.as_ptr().cast()) };
    Ok(Some(selected))
}
