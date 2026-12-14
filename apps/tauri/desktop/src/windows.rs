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
use tauri::{WebviewWindow, WindowEvent};
use windows_sys::Win32::Foundation::{HWND, POINT, RECT};
use windows_sys::Win32::Graphics::Gdi::ClientToScreen;
use windows_sys::Win32::System::LibraryLoader::GetModuleHandleW;
use windows_sys::Win32::UI::Controls::Dialogs::*;
use windows_sys::Win32::UI::WindowsAndMessaging::*;
use windows_sys::w;

pub(super) struct Surface(NonZeroIsize);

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

fn place(front: HWND, back: HWND) {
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
            // Put only the video behind this WebView2 window without activating either window.
            SetWindowPos(
                back,
                front,
                origin.x,
                origin.y,
                bounds.right,
                bounds.bottom,
                SWP_NOACTIVATE | SWP_SHOWWINDOW,
            );
        }
    }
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
    let surface = Surface(back);
    place(front as HWND, back.get() as HWND);
    window.on_window_event(move |event| match event {
        WindowEvent::Moved(_)
        | WindowEvent::Resized(_)
        | WindowEvent::ScaleFactorChanged { .. }
        | WindowEvent::Focused(_) => {
            if unsafe { IsWindow(back.get() as HWND) } != 0 {
                place(front as HWND, back.get() as HWND);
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
