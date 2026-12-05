use gtk::prelude::*;
use mediamanager_native_playback::NativePlayer;
use raw_window_handle::{
    HandleError, HasWindowHandle, RawWindowHandle, WindowHandle, XlibWindowHandle,
};
use serde::Serialize;
use std::cell::RefCell;
use std::path::{Path, PathBuf};
use tauri::{Manager, WebviewWindow};

struct Surface(gtk::Window);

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

struct Playback {
    player: NativePlayer<Surface>,
    file: Option<PathBuf>,
    window_title: String,
}

thread_local! { static PLAYBACK: RefCell<Option<Playback>> = const { RefCell::new(None) }; }

fn with_player<T>(action: impl FnOnce(&mut Playback) -> Result<T, String>) -> Result<T, String> {
    PLAYBACK
        .with_borrow_mut(|state| action(state.as_mut().ok_or("The native surface is unavailable")?))
}

fn open(path: &Path) -> Result<(), String> {
    let path = path.canonicalize().map_err(|e| e.to_string())?;
    if !path.is_file() {
        return Err("Select a local media file".into());
    }
    with_player(|state| {
        state
            .player
            .open(path.to_str().ok_or("The file name is not valid UTF-8")?)?;
        state.player.set_paused(false)?;
        state.file = Some(path);
        Ok(())
    })
}

#[derive(Serialize)]
struct Status {
    title: Option<String>,
    time: f64,
    duration: f64,
    paused: bool,
    ended: bool,
}

#[tauri::command]
fn playback_status(window: WebviewWindow) -> Result<Status, String> {
    with_player(|state| {
        if let Some(error) = state.player.take_error() {
            state.file = None;
            return Err(error);
        }
        let status = state.player.status();
        let name = state
            .file
            .as_deref()
            .and_then(Path::file_name)
            .map(|name| name.to_string_lossy().into_owned());
        let title = match &name {
            Some(file) if status.paused => format!("{file} (Paused) | MediaManager"),
            Some(file) => format!("{file} | MediaManager"),
            None => "MediaManager".into(),
        };
        if title != state.window_title {
            window.set_title(&title).map_err(|e| e.to_string())?;
            state.window_title = title;
        }
        Ok(Status {
            title: name,
            time: status.position.unwrap_or_default(),
            duration: status.duration.unwrap_or_default(),
            paused: status.paused,
            ended: status.ended,
        })
    })
}

#[tauri::command]
fn choose_file(window: WebviewWindow) -> Result<(), String> {
    let parent = window.gtk_window().map_err(|e| e.to_string())?;
    let chooser = gtk::FileChooserNative::new(
        Some("Open media"),
        Some(&parent),
        gtk::FileChooserAction::Open,
        Some("Open"),
        Some("Cancel"),
    );
    if chooser.run() == gtk::ResponseType::Accept {
        open(&chooser.filename().ok_or("Select a local media file")?)?;
    }
    Ok(())
}

#[tauri::command]
fn set_paused(paused: bool) -> Result<(), String> {
    with_player(|state| state.player.set_paused(paused))
}

#[tauri::command]
fn seek(seconds: f64) -> Result<(), String> {
    with_player(|state| state.player.seek(seconds))
}

#[tauri::command]
fn stop() -> Result<(), String> {
    with_player(|state| {
        state.player.stop()?;
        state.file = None;
        Ok(())
    })
}

#[tauri::command]
fn fullscreen(window: WebviewWindow, enabled: bool) -> Result<(), String> {
    window.set_fullscreen(enabled).map_err(|e| e.to_string())
}

fn place_video(front: &gtk::ApplicationWindow, back: &gtk::Window) {
    if let Some(window) = front.window() {
        let (_, x, y) = window.origin();
        back.move_(x, y);
        back.resize(window.width().max(1), window.height().max(1));
    }
}

fn setup(window: &WebviewWindow) -> Result<(), Box<dyn std::error::Error>> {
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
    let mut software = false;
    let mut file = None;
    for arg in std::env::args_os().skip(1) {
        if arg == "--software-gpu" {
            software = true;
        } else if file.is_none() {
            file = Some(PathBuf::from(arg));
        } else {
            return Err("Pass one local media file at a time".into());
        }
    }
    let player = NativePlayer::attach(Surface(back), software)?;
    PLAYBACK.with_borrow_mut(|state| {
        *state = Some(Playback {
            player,
            file: None,
            window_title: String::new(),
        })
    });
    if let Some(path) = file {
        open(&path)?;
    }
    window.show()?;
    Ok(())
}

fn main() {
    tauri::Builder::default()
        .invoke_handler(tauri::generate_handler![
            playback_status,
            choose_file,
            set_paused,
            seek,
            stop,
            fullscreen
        ])
        .setup(|app| {
            setup(
                &app.get_webview_window("player")
                    .ok_or("Missing player window")?,
            )
        })
        .run(tauri::generate_context!())
        .expect("Cannot run the MediaManager desktop player");
}
