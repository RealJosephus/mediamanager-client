use super::web_engine::Placement;
use super::{PLAYBACK, Playback, with_player};
use mediamanager_native_playback::{NativePlayer, PlaybackStatus};
use std::ffi::{CStr, c_char, c_void};
use std::os::unix::ffi::OsStrExt;
use std::path::PathBuf;
use std::ptr::NonNull;
use tauri::{WebviewWindow, WindowEvent};
use tokio::sync::oneshot;

unsafe extern "C" {
    fn mm_metal_create(parent: *mut c_void) -> *mut c_void;
    fn mm_metal_layer(view: *mut c_void) -> *mut c_void;
    fn mm_metal_prepare_fullscreen(view: *mut c_void);
    fn mm_metal_place(view: *mut c_void, rects: *const i32);
    fn mm_metal_destroy(view: *mut c_void);
    fn mm_pip_supported(view: *mut c_void) -> bool;
    fn mm_pip_prepare(
        view: *mut c_void,
        position: f64,
        duration: f64,
        aspect: f64,
        paused: bool,
        seekable: bool,
        event: extern "C" fn(*mut c_void, u32, f64),
    ) -> *mut c_void;
    fn mm_pip_update(view: *mut c_void, duration: f64, aspect: f64, paused: bool, seekable: bool);
    fn mm_pip_close(view: *mut c_void);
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
        // NativePlayer has joined the rendering thread before dropping its surface.
        unsafe { mm_pip_close(self.0.as_ptr()) }
        unsafe { mm_metal_destroy(self.0.as_ptr()) }
    }
}

pub(super) struct Picture {
    layer: NonNull<c_void>,
    revision: u64,
    live: bool,
    pending: Option<oneshot::Sender<Result<(), String>>>,
}

fn duration(status: &PlaybackStatus, live: bool) -> f64 {
    // A sliding playlist can report a finite duration and support seeks
    // inside the current buffer. It is not the programme's time range.
    if live {
        return 0.0;
    }
    status
        .duration
        .filter(|s| s.is_finite() && *s > 0.0)
        .unwrap_or_default()
}

fn picture_aspect(status: &PlaybackStatus) -> f64 {
    status
        .display_aspect
        .filter(|value| value.is_finite() && *value > 0.0)
        .or_else(|| {
            let height = status.height.filter(|value| *value > 0)?;
            Some(f64::from(status.width?) / f64::from(height))
        })
        .unwrap_or_default()
}

fn can_start(state: &Playback, status: &PlaybackStatus) -> bool {
    !state.protected_content
        && state.picture.is_none()
        && state.title.is_some()
        && !status.ended
        && !status.idle
        && !status.buffering
        && status.width.is_some_and(|v| v > 0)
        && status.height.is_some_and(|v| v > 0)
        && state.player.can_output_apple_samples()
        && unsafe { mm_pip_supported(state.player.surface().0.as_ptr()) }
}

pub(super) fn close_picture(state: &mut Playback) -> Result<(), String> {
    state.picture_capable_revision = None;
    if let Some(picture) = state.picture.as_mut() {
        if let Some(callback) = picture.pending.take() {
            let _ = callback.send(Err("Picture in Picture did not start".into()));
        }
        // The output may hold a raw pointer until mpv switches back. Keep the
        // owner on failure so a subsequent stop or player drop can release it.
        unsafe {
            state.player.set_apple_sample_output(None)?;
            mm_pip_close(state.player.surface().0.as_ptr());
        }
        state.picture = None;
    }
    Ok(())
}

pub(super) fn update_picture(
    state: &mut Playback,
    status: &PlaybackStatus,
) -> Result<bool, String> {
    if let Some(picture) = &state.picture {
        if picture.revision != status.track_revision
            || status.ended
            || status.idle
            || state.protected_content
        {
            // Rebuilding the Metal video chain can clear mpv's EOF flag
            // before a suspended WebView has a chance to observe it.
            if status.ended && status.track_revision == picture.revision {
                state.last_clock.observe(status);
                state.ended_picture = Some(state.last_clock);
            }
            close_picture(state)?;
        } else {
            let length = duration(status, picture.live);
            unsafe {
                mm_pip_update(
                    state.player.surface().0.as_ptr(),
                    length,
                    picture_aspect(status),
                    status.paused,
                    status.seekable && length > 0.0,
                );
            }
            return Ok(picture.pending.is_none());
        }
        return Ok(false);
    }
    // The decoder can lose its format during a seek. Keep the control for
    // this already verified movie until the new picture settles.
    if awaiting_seek(state, status) {
        return Ok(true);
    }
    let supported = can_start(state, status);
    state.picture_capable_revision = supported.then_some(status.track_revision);
    Ok(supported)
}

fn awaiting_seek(state: &Playback, status: &PlaybackStatus) -> bool {
    status.seeking
        && !status.idle
        && !status.ended
        && !state.protected_content
        && state.title.is_some()
        && state.picture.is_none()
        && state.picture_capable_revision == Some(status.track_revision)
}

// AVKit commands are delivered on the AppKit thread after delegate callbacks
// return. Never apply a time or play state to a different edition.
extern "C" fn picture_event(layer: *mut c_void, event: u32, value: f64) {
    // Keep in sync with MMEvent in picture_in_picture.m.
    const STARTED: u32 = 1;
    const ENDED: u32 = 2;
    const FAILED: u32 = 3;
    const PLAY: u32 = 4;
    const PAUSE: u32 = 5;
    const SKIP: u32 = 6;
    const REFRESH: u32 = 7;
    let _ = with_player(|state| {
        let Some(picture) = state.picture.as_mut().filter(|p| p.layer.as_ptr() == layer) else {
            return Ok(());
        };
        let status = state.player.status();
        state.last_clock.observe(&status);
        if event == REFRESH
            || status.track_revision != picture.revision
            || status.idle
            || status.ended
        {
            return update_picture(state, &status).map(|_| ());
        }
        if matches!(event, ENDED | FAILED) {
            return close_picture(state);
        }
        match event {
            STARTED => {
                if let Some(callback) = picture.pending.take() {
                    if callback.send(Ok(())).is_err() {
                        return close_picture(state);
                    }
                }
            }
            PLAY | PAUSE => state.player.set_paused(event == PAUSE)?,
            SKIP if value.is_finite()
                && status.seekable
                && duration(&status, picture.live) > 0.0 =>
            {
                if let Some(now) = status.position.filter(|v| v.is_finite()) {
                    state.player.seek_on_track(
                        picture.revision,
                        (now + value).clamp(0.0, duration(&status, picture.live)),
                    )?;
                }
            }
            _ => {}
        }
        let updated = state.status();
        update_picture(state, &updated)?;
        Ok(())
    });
}

enum PictureRequest {
    Seeking,
    Starting(oneshot::Receiver<Result<(), String>>),
    Closed,
}

fn prepare_picture(
    state: &mut Playback,
    revision: u64,
    live: bool,
) -> Result<PictureRequest, String> {
    let status = state.status();
    if status.track_revision == revision && awaiting_seek(state, &status) {
        return Ok(PictureRequest::Seeking);
    }
    if status.track_revision != revision || !can_start(state, &status) {
        return Err("Picture in Picture is unavailable for this movie".into());
    }
    let length = duration(&status, live);
    let position = status
        .position
        .filter(|v| v.is_finite() && *v >= 0.0)
        .unwrap_or_default();
    let view = state.player.surface().0.as_ptr();
    let layer = NonNull::new(unsafe {
        mm_pip_prepare(
            view,
            position,
            length,
            picture_aspect(&status),
            status.paused,
            status.seekable && length > 0.0,
            picture_event,
        )
    })
    .ok_or("Cannot create Picture in Picture")?;
    let (respond, wait) = oneshot::channel();
    state.picture = Some(Picture {
        layer,
        revision,
        live,
        pending: Some(respond),
    });
    // AppKit retains the layer and its timebase until close_picture or Surface::drop.
    if let Err(error) = unsafe { state.player.set_apple_sample_output(Some(layer)) } {
        close_picture(state)?;
        return Err(error);
    }
    Ok(PictureRequest::Starting(wait))
}

#[tauri::command]
pub(super) async fn picture_in_picture(
    window: WebviewWindow,
    revision: u64,
    exit: bool,
    live: bool,
) -> Result<(), String> {
    if window.label() != "player" {
        return Err("Picture in Picture requires the player window".into());
    }
    // Never block AppKit or attach the sample output to the pre-seek clock.
    // Revalidate the source and decoder before creating a controller.
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(3);
    loop {
        let (send, receive) = oneshot::channel();
        window
            .run_on_main_thread(move || {
                let _ = send.send(with_player(|state| {
                    if exit {
                        if state
                            .picture
                            .as_ref()
                            .is_some_and(|p| p.revision == revision && p.pending.is_none())
                        {
                            close_picture(state)?;
                        }
                        return Ok(PictureRequest::Closed);
                    }
                    prepare_picture(state, revision, live)
                }));
            })
            .map_err(|e| e.to_string())?;
        match receive.await.map_err(|_| "The player is unavailable")?? {
            PictureRequest::Closed => return Ok(()),
            PictureRequest::Starting(started) => {
                return started.await.map_err(|_| "The player was closed")?;
            }
            PictureRequest::Seeking => {
                if std::time::Instant::now() >= deadline {
                    return Err("The movie is still seeking".into());
                }
                tokio::time::sleep(std::time::Duration::from_millis(32)).await;
            }
        }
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
