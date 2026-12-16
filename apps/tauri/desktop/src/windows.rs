use super::PLAYBACK;
use raw_window_handle::{
    HandleError, HasWindowHandle, RawWindowHandle, Win32WindowHandle, WindowHandle,
};
use std::ffi::OsString;
use std::io;
use std::num::NonZeroIsize;
use std::os::windows::ffi::OsStringExt;
use std::path::PathBuf;
use std::ptr::{null, null_mut};
use std::sync::{Arc, Mutex};
use tauri::{WebviewWindow, WindowEvent};
use windows_sys::Win32::Foundation::{HWND, POINT, RECT};
use windows_sys::Win32::Graphics::Gdi::{
    ClientToScreen, CreateRectRgn, DeleteObject, SetWindowRgn,
};
use windows_sys::Win32::System::LibraryLoader::GetModuleHandleW;
use windows_sys::Win32::UI::Controls::Dialogs::*;
use windows_sys::Win32::UI::WindowsAndMessaging::*;
use windows_sys::w;

#[derive(Clone, Copy)]
pub(super) struct Placement {
    pub video: RECT,
    pub viewport: RECT,
}

pub(super) struct Surface(NonZeroIsize, isize, Arc<Mutex<Option<Placement>>>);

impl Surface {
    pub(super) fn present(&self, rect: Option<Placement>) {
        *self.2.lock().unwrap() = rect;
        place(self.1 as HWND, self.0.get() as HWND, rect);
    }
}

impl HasWindowHandle for Surface {
    fn window_handle(&self) -> Result<WindowHandle<'_>, HandleError> {
        // This surface outlives the mpv child and is destroyed on the window thread.
        Ok(unsafe {
            WindowHandle::borrow_raw(RawWindowHandle::Win32(Win32WindowHandle::new(self.0)))
        })
    }
}

impl Drop for Surface {
    fn drop(&mut self) {
        unsafe {
            DestroyWindow(self.0.get() as HWND);
        }
    }
}

fn place(front: HWND, back: HWND, placement: Option<Placement>) {
    let mut bounds = RECT::default();
    let mut origin = POINT::default();
    unsafe {
        if IsIconic(front) != 0 || IsWindowVisible(front) == 0 {
            ShowWindow(back, SW_HIDE);
        } else if GetClientRect(front, &mut bounds) != 0
            && ClientToScreen(front, &mut origin) != 0
            && bounds.right > 0
            && bounds.bottom > 0
        {
            if let Some(Placement { video, viewport }) = placement {
                // Clip, do not scale, when the document scrolls behind the toolbar.
                let left = viewport.left.max(video.left).max(0);
                let top = viewport.top.max(video.top).max(0);
                let right = viewport.right.min(video.right).min(bounds.right);
                let bottom = viewport.bottom.min(video.bottom).min(bounds.bottom);
                if left >= right || top >= bottom {
                    ShowWindow(back, SW_HIDE);
                    return;
                }
                let region = CreateRectRgn(
                    left - video.left,
                    top - video.top,
                    right - video.left,
                    bottom - video.top,
                );
                if region.is_null() || SetWindowRgn(back, region, 1) == 0 {
                    if !region.is_null() {
                        DeleteObject(region);
                    }
                    ShowWindow(back, SW_HIDE);
                    return;
                }
                bounds = video;
            } else {
                SetWindowRgn(back, null_mut(), 1);
            }
            // Put only the video behind this WebView2 window without activating either window.
            SetWindowPos(
                back,
                front,
                origin.x + bounds.left,
                origin.y + bounds.top,
                bounds.right - bounds.left,
                bounds.bottom - bounds.top,
                SWP_NOACTIVATE | SWP_SHOWWINDOW,
            );
        }
    }
}

// The trusted shell provides the caption only when its tab strip is visible.
// Keep Windows' system menu labels, sizing border, drag and snap behavior.
pub(super) fn caption(window: &WebviewWindow, action: &str) -> tauri::Result<serde_json::Value> {
    let handle = window.hwnd()?.0 as HWND;
    let maximized = unsafe { IsZoomed(handle) != 0 };
    match action {
        "attach" => {
            let menu = unsafe { GetSystemMenu(handle, 0) };
            let label = |id, fallback: &str| {
                let mut buf = [0; 128];
                let len = unsafe { GetMenuStringW(menu, id, buf.as_mut_ptr(), 128, MF_BYCOMMAND) };
                let name = String::from_utf16_lossy(&buf[..len.max(0) as usize]);
                let name = name
                    .split(['\t', '('])
                    .next()
                    .unwrap_or("")
                    .trim()
                    .replace('&', "");
                if name.is_empty() {
                    fallback.to_owned()
                } else {
                    name
                }
            };
            let labels = serde_json::json!({
                "minimize":label(SC_MINIMIZE, "Minimize"), "maximize":label(SC_MAXIMIZE, "Maximize"),
                "restore":label(SC_RESTORE, "Restore"), "close":label(SC_CLOSE, "Close"), "maximized":maximized
            });
            window.set_decorations(false)?;
            return Ok(labels);
        }
        "detach" => window.set_decorations(true)?,
        "state" => return Ok(serde_json::Value::Bool(maximized)),
        "minimize" => window.minimize()?,
        "maximize" if maximized => window.unmaximize()?,
        "maximize" => window.maximize()?,
        "close" => window.close()?,
        _ => {}
    }
    Ok(serde_json::Value::Null)
}

pub(super) fn create(window: &WebviewWindow) -> Result<Surface, Box<dyn std::error::Error>> {
    let front = window.hwnd()?.0 as isize;
    let back = unsafe {
        CreateWindowExW(
            WS_EX_NOACTIVATE | WS_EX_TOOLWINDOW,
            w!("STATIC"),
            w!("MediaManager video"),
            WS_POPUP | WS_CLIPCHILDREN,
            0,
            0,
            1,
            1,
            null_mut(),
            null_mut(),
            GetModuleHandleW(null()),
            null(),
        )
    };
    let back = NonZeroIsize::new(back as isize).ok_or_else(io::Error::last_os_error)?;
    let placement = Arc::new(Mutex::new(None));
    let surface = Surface(back, front, placement.clone());
    place(front as HWND, back.get() as HWND, None);
    window.on_window_event(move |event| match event {
        WindowEvent::Moved(_)
        | WindowEvent::Resized(_)
        | WindowEvent::ScaleFactorChanged { .. }
        | WindowEvent::Focused(_) => {
            if unsafe { IsWindow(back.get() as HWND) } != 0 {
                let current = *placement.lock().unwrap();
                place(front as HWND, back.get() as HWND, current);
            }
        }
        WindowEvent::Destroyed => PLAYBACK.with_borrow_mut(|state| {
            state.take();
        }),
        _ => {}
    });
    Ok(surface)
}

pub(super) fn pick(window: &WebviewWindow, audio_only: bool) -> Result<Option<PathBuf>, String> {
    let owner = window.hwnd().map_err(|e| e.to_string())?.0;
    let mut file = vec![0u16; 32768];
    let mut config: OPENFILENAMEW = unsafe { std::mem::zeroed() };
    config.lStructSize = std::mem::size_of::<OPENFILENAMEW>() as u32;
    config.hwndOwner = owner;
    config.lpstrTitle = w!("Open media");
    config.lpstrFilter = if audio_only {
        w!(
            "Audio files\0*.mp3;*.m4a;*.m4b;*.mka;*.flac;*.ogg;*.oga;*.opus;*.aac;*.alac;*.wav;*.aif;*.aiff;*.dts;*.truehd;*.ac3;*.eac3;*.wma;*.ape;*.wv;*.dsf;*.dff\0All files\0*.*\0"
        )
    } else {
        w!(
            "Media files\0*.mkv;*.mp4;*.webm;*.mov;*.avi;*.m4v;*.mpg;*.flac;*.mp3;*.mka\0All files\0*.*\0"
        )
    };
    config.lpstrFile = file.as_mut_ptr();
    config.nMaxFile = file.len() as u32;
    config.Flags = OFN_FILEMUSTEXIST | OFN_PATHMUSTEXIST | OFN_NOCHANGEDIR | OFN_EXPLORER;
    if unsafe { GetOpenFileNameW(&mut config) } == 0 {
        let error = unsafe { CommDlgExtendedError() };
        return if error == 0 {
            Ok(None)
        } else {
            Err(format!("The file dialog failed ({error})"))
        };
    }
    let end = file
        .iter()
        .position(|v| *v == 0)
        .ok_or("Invalid file name")?;
    Ok(Some(PathBuf::from(OsString::from_wide(&file[..end]))))
}
