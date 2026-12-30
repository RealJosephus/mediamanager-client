use super::PLAYBACK;
use super::web_engine::Placement;
use gtk::prelude::*;
use mediamanager_native_playback::NativePlayer;
use raw_window_handle::{
    HandleError, HasWindowHandle, RawWindowHandle, WindowHandle, XlibWindowHandle,
};
use std::cell::Cell;
use std::ffi::c_void;
use std::path::PathBuf;
use std::ptr::NonNull;
use std::rc::Rc;
use tauri::WebviewWindow;

unsafe extern "C" {
    fn mm_wayland_create(widget: *mut c_void) -> *mut c_void;
    fn mm_wayland_destroy(host: *mut c_void);
}

// GTK owns a reference to every toplevel. Only the player may destroy the
// video parent, and only after mpv has retired the embedded output window.
pub(super) struct VideoWindow(gtk::Window);

impl Drop for VideoWindow {
    fn drop(&mut self) {
        // All front-window callbacks use Weak<VideoWindow>, so none can
        // reach this widget once destruction starts. A delete event queued
        // by gtk_window_close may never run as the GTK loop is exiting.
        unsafe { self.0.destroy() }
    }
}

pub(super) enum Surface {
    X11 {
        front: gtk::glib::WeakRef<gtk::ApplicationWindow>,
        back: Rc<VideoWindow>,
        placement: Rc<Cell<Option<Placement>>>,
    },
    Wayland(NonNull<c_void>),
}

impl Surface {
    pub(super) fn supports_inline(&self) -> bool {
        // A wl_subsurface is not clipped to its parent. Do not let a
        // scrolled page draw beyond the window on that compositor.
        matches!(self, Self::X11 { .. })
    }

    pub(super) fn present(&self, rect: Option<Placement>) {
        if let Self::X11 {
            front,
            back,
            placement,
        } = self
            && let Some(front) = front.upgrade()
        {
            placement.set(rect);
            place_video(&front, &back.0, rect);
        }
    }

    pub(super) fn attach(self, software: bool) -> Result<NativePlayer<Self>, String> {
        if let Surface::Wayland(host) = self {
            // This surface owns the subsurface and its callbacks until mpv shuts down.
            unsafe { NativePlayer::attach_wayland(self, host, software) }
        } else {
            NativePlayer::attach(self, software)
        }
    }
}

impl Drop for Surface {
    fn drop(&mut self) {
        if let Surface::Wayland(host) = self {
            unsafe { mm_wayland_destroy(host.as_ptr()) };
        }
    }
}

impl HasWindowHandle for Surface {
    fn window_handle(&self) -> Result<WindowHandle<'_>, HandleError> {
        let Self::X11 { back, .. } = self else {
            return Err(HandleError::NotSupported);
        };
        let native = back.0.window().ok_or(HandleError::Unavailable)?;
        let window = native
            .downcast::<gdkx11::X11Window>()
            .map_err(|_| HandleError::NotSupported)?;
        // The player owns the GTK window and destroys its mpv child before dropping this surface.
        Ok(unsafe {
            WindowHandle::borrow_raw(RawWindowHandle::Xlib(XlibWindowHandle::new(window.xid())))
        })
    }
}

pub(super) fn pick(window: &WebviewWindow, audio_only: bool) -> Result<Option<PathBuf>, String> {
    let parent = window.gtk_window().map_err(|e| e.to_string())?;
    let chooser = gtk::FileChooserNative::new(
        Some("Open media"),
        Some(&parent),
        gtk::FileChooserAction::Open,
        Some("Open"),
        Some("Cancel"),
    );
    if audio_only {
        let audio = gtk::FileFilter::new();
        audio.set_name(Some("Audio files"));
        audio.add_mime_type("audio/*");
        for pattern in ["*.m4b", "*.mka", "*.dts", "*.truehd", "*.dsf", "*.dff"] {
            audio.add_pattern(pattern);
        }
        chooser.add_filter(audio);
        let all = gtk::FileFilter::new();
        all.set_name(Some("All files"));
        all.add_pattern("*");
        chooser.add_filter(all);
    }
    Ok(if chooser.run() == gtk::ResponseType::Accept {
        Some(chooser.filename().ok_or("Select a local media file")?)
    } else {
        None
    })
}

fn place_video(front: &gtk::ApplicationWindow, back: &gtk::Window, rect: Option<Placement>) {
    use gtk::cairo::{RectangleInt, Region};
    if let (Some(window), Some(target)) = (front.window(), back.window()) {
        let (_, x, y) = window.origin();
        if let Some(placement) = rect {
            let Some(clip) = placement.clip(window.width(), window.height()) else {
                target.shape_combine_region(Some(&Region::create()), 0, 0);
                return;
            };
            let region = Region::create_rectangle(&RectangleInt::new(
                clip.left,
                clip.top,
                clip.right - clip.left,
                clip.bottom - clip.top,
            ));
            target.shape_combine_region(Some(&region), 0, 0);
            let video = placement.video;
            back.move_(x + video.left, y + video.top);
            back.resize(video.right - video.left, video.bottom - video.top);
        } else {
            target.shape_combine_region(None, 0, 0);
            back.move_(x, y);
            back.resize(window.width().max(1), window.height().max(1));
        }
    }
}

pub(super) fn create(window: &WebviewWindow) -> Result<Surface, Box<dyn std::error::Error>> {
    let front = window.gtk_window()?;
    if !gtk::prelude::WidgetExt::display(&front).is::<gdkx11::X11Display>() {
        front.show();
        let host = NonNull::new(unsafe { mm_wayland_create(front.as_ptr().cast()) })
            .ok_or("Cannot create the Wayland video subsurface")?;
        front.connect_destroy(release_player);
        return Ok(Surface::Wayland(host));
    }
    let back = gtk::Window::new(gtk::WindowType::Toplevel);
    back.set_title("MediaManager video");
    back.set_decorated(false);
    back.set_deletable(false);
    back.connect_delete_event(|_, _| gtk::glib::Propagation::Stop);
    back.set_accept_focus(false);
    back.set_skip_taskbar_hint(true);
    back.set_skip_pager_hint(true);
    back.set_default_size(960, 540);
    back.show();
    front.set_transient_for(Some(&back));
    let back = Rc::new(VideoWindow(back));
    let placement = Rc::new(Cell::new(None));
    let rect = placement.clone();
    let target = Rc::downgrade(&back);
    front.connect_configure_event(move |front, _| {
        if let Some(target) = target.upgrade() {
            place_video(front, &target.0, rect.get());
        }
        false
    });
    let rect = placement.clone();
    let target = Rc::downgrade(&back);
    front.connect_map(move |front| {
        if let Some(target) = target.upgrade() {
            target.0.show();
            place_video(front, &target.0, rect.get());
        }
    });
    let target = Rc::downgrade(&back);
    front.connect_unmap(move |_| {
        if let Some(target) = target.upgrade() {
            target.0.hide();
        }
    });
    front.connect_destroy(release_player);
    Ok(Surface::X11 {
        front: front.downgrade(),
        back,
        placement,
    })
}

fn release_player(_: &gtk::ApplicationWindow) {
    super::web_engine::release_window();
    // Drop outside the thread-local borrow. Surface owns the only close of
    // the video window, after mpv has joined its output thread.
    drop(PLAYBACK.with_borrow_mut(Option::take));
}
