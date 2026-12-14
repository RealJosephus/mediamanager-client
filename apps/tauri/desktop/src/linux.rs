use super::PLAYBACK;
use gtk::prelude::*;
use mediamanager_native_playback::NativePlayer;
use raw_window_handle::{
    HandleError, HasWindowHandle, RawWindowHandle, WindowHandle, XlibWindowHandle,
};
use std::ffi::c_void;
use std::path::PathBuf;
use std::ptr::NonNull;
use tauri::WebviewWindow;

unsafe extern "C" {
    fn mm_wayland_create(widget: *mut c_void) -> *mut c_void;
    fn mm_wayland_destroy(host: *mut c_void);
}

pub(super) enum Surface {
    X11(gtk::Window),
    Wayland(NonNull<c_void>),
}

impl Surface {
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
        match self {
            Surface::Wayland(host) => unsafe { mm_wayland_destroy(host.as_ptr()) },
            Surface::X11(back) => back.close(),
        }
    }
}

impl HasWindowHandle for Surface {
    fn window_handle(&self) -> Result<WindowHandle<'_>, HandleError> {
        let Self::X11(back) = self else {
            return Err(HandleError::NotSupported);
        };
        let native = back.window().ok_or(HandleError::Unavailable)?;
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

fn place_video(front: &gtk::ApplicationWindow, back: &gtk::Window) {
    if let Some(window) = front.window() {
        let (_, x, y) = window.origin();
        back.move_(x, y);
        back.resize(window.width().max(1), window.height().max(1));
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
    back.set_accept_focus(false);
    back.set_skip_taskbar_hint(true);
    back.set_skip_pager_hint(true);
    back.set_default_size(960, 540);
    back.show();
    front.set_transient_for(Some(&back));
    let target = back.clone();
    front.connect_configure_event(move |front, _| {
        place_video(front, &target);
        false
    });
    let target = back.clone();
    front.connect_map(move |front| {
        target.show();
        place_video(front, &target);
    });
    let target = back.clone();
    front.connect_unmap(move |_| target.hide());
    front.connect_destroy(release_player);
    Ok(Surface::X11(back))
}

fn release_player(_: &gtk::ApplicationWindow) {
    // Drop outside the thread-local borrow. Surface owns the only close of
    // the video window, after mpv has joined its output thread.
    drop(PLAYBACK.with_borrow_mut(Option::take));
}
