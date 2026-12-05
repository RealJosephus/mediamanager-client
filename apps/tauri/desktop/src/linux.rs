use super::PLAYBACK;
use gtk::prelude::*;
use raw_window_handle::{
    HandleError, HasWindowHandle, RawWindowHandle, WindowHandle, XlibWindowHandle,
};
use std::path::PathBuf;
use tauri::WebviewWindow;

pub(super) struct Surface(gtk::Window);

impl HasWindowHandle for Surface {
    fn window_handle(&self) -> Result<WindowHandle<'_>, HandleError> {
        let native = self.0.window().ok_or(HandleError::Unavailable)?;
        let window = native
            .downcast::<gdkx11::X11Window>()
            .map_err(|_| HandleError::NotSupported)?;
        // The player owns the GTK window and destroys its mpv child before dropping this surface.
        Ok(unsafe {
            WindowHandle::borrow_raw(RawWindowHandle::Xlib(XlibWindowHandle::new(window.xid())))
        })
    }
}

pub(super) fn pick(window: &WebviewWindow) -> Result<Option<PathBuf>, String> {
    let parent = window.gtk_window().map_err(|e| e.to_string())?;
    let chooser = gtk::FileChooserNative::new(
        Some("Open media"),
        Some(&parent),
        gtk::FileChooserAction::Open,
        Some("Open"),
        Some("Cancel"),
    );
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
    let target = back.clone();
    front.connect_destroy(move |_| {
        PLAYBACK.with_borrow_mut(|state| {
            state.take();
        });
        target.close();
    });
    Ok(Surface(back))
}
