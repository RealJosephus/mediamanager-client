use super::PLAYBACK;
use super::web_engine::Placement;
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
use windows_sys::Win32::UI::Shell::{DefSubclassProc, RemoveWindowSubclass, SetWindowSubclass};
use windows_sys::Win32::UI::WindowsAndMessaging::*;
use windows_sys::w;

pub(super) struct Surface(NonZeroIsize, isize, Arc<Mutex<Option<Placement>>>);

impl Surface {
    pub(super) fn supports_inline(&self) -> bool {
        true
    }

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
            if let Some(placement) = placement {
                // Clip, do not scale, when the document scrolls behind the toolbar.
                let Some(clip) = placement.clip(bounds.right, bounds.bottom) else {
                    ShowWindow(back, SW_HIDE);
                    return;
                };
                let region = CreateRectRgn(clip.left, clip.top, clip.right, clip.bottom);
                if region.is_null() || SetWindowRgn(back, region, 1) == 0 {
                    if !region.is_null() {
                        DeleteObject(region);
                    }
                    ShowWindow(back, SW_HIDE);
                    return;
                }
                let video = placement.video;
                bounds = RECT {
                    left: video.left,
                    top: video.top,
                    right: video.right,
                    bottom: video.bottom,
                };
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

// WebView2 owns the client area. Windows asks the HWND under the pointer
// for HTMAXBUTTON, so the real button needs its own non-painting hit area.
const MAXIMIZE_ID: i32 = 0x4d4d;

struct MaximizeTarget {
    window: WebviewWindow,
    hovered: std::cell::Cell<bool>,
}

impl MaximizeTarget {
    fn hover(&self, hovered: bool) {
        if self.hovered.replace(hovered) != hovered {
            let _ = self.window.eval(format!(
                "document.querySelector('.caption-maximize')?.toggleAttribute('data-native-hover',{hovered})"
            ));
        }
    }
}

unsafe extern "system" fn caption_proc(
    hwnd: HWND,
    message: u32,
    wp: usize,
    lp: isize,
    id: usize,
    data: usize,
) -> isize {
    use windows_sys::Win32::Graphics::Gdi::ValidateRect;
    use windows_sys::Win32::UI::Input::KeyboardAndMouse::{
        GetCapture, ReleaseCapture, SetCapture, TME_LEAVE, TME_NONCLIENT, TRACKMOUSEEVENT,
        TrackMouseEvent,
    };
    // The child owns the subclass data until WM_NCDESTROY.
    unsafe {
        let target = &*(data as *const MaximizeTarget);
        match message {
            WM_NCHITTEST => return HTMAXBUTTON as isize,
            WM_ERASEBKGND => return 1,
            WM_PAINT => {
                ValidateRect(hwnd, null());
                return 0;
            }
            WM_NCMOUSEMOVE if !target.hovered.get() => {
                let mut tracking = TRACKMOUSEEVENT {
                    cbSize: size_of::<TRACKMOUSEEVENT>() as u32,
                    dwFlags: TME_NONCLIENT | TME_LEAVE,
                    hwndTrack: hwnd,
                    dwHoverTime: 0,
                };
                if TrackMouseEvent(&mut tracking) != 0 {
                    target.hover(true);
                }
            }
            WM_NCMOUSELEAVE => target.hover(false),
            WM_SHOWWINDOW if wp == 0 => {
                target.hover(false);
                if GetCapture() == hwnd {
                    ReleaseCapture();
                }
            }
            WM_NCLBUTTONDOWN | WM_NCLBUTTONDBLCLK => {
                SetCapture(hwnd);
                return 0;
            }
            WM_LBUTTONUP | WM_NCLBUTTONUP if GetCapture() == hwnd => {
                ReleaseCapture();
                let mut point = POINT::default();
                if GetCursorPos(&mut point) != 0 && WindowFromPoint(point) == hwnd {
                    let owner = GetParent(hwnd);
                    let command = if IsZoomed(owner) != 0 {
                        SC_RESTORE
                    } else {
                        SC_MAXIMIZE
                    };
                    PostMessageW(owner, WM_SYSCOMMAND, command as usize, 0);
                }
                return 0;
            }
            WM_NCDESTROY => {
                RemoveWindowSubclass(hwnd, Some(caption_proc), id);
                drop(Box::from_raw(data as *mut MaximizeTarget));
            }
            _ => {}
        }
        DefSubclassProc(hwnd, message, wp, lp)
    }
}

pub(super) fn caption(window: &WebviewWindow, bounds: Option<[i32; 4]>) -> tauri::Result<()> {
    let owner = window.hwnd()?.0 as HWND;
    unsafe {
        let mut button = GetDlgItem(owner, MAXIMIZE_ID);
        let Some([left, top, right, bottom]) =
            bounds.filter(|&[x, y, right, bottom]| x >= 0 && y >= 0 && right > x && bottom > y)
        else {
            if !button.is_null() {
                ShowWindow(button, SW_HIDE);
            }
            return Ok(());
        };
        if button.is_null() {
            button = CreateWindowExW(
                0,
                w!("STATIC"),
                null(),
                WS_CHILD | WS_CLIPSIBLINGS | windows_sys::Win32::System::SystemServices::SS_NOTIFY,
                0,
                0,
                0,
                0,
                owner,
                MAXIMIZE_ID as HMENU,
                GetModuleHandleW(null()),
                null(),
            );
            if button.is_null() {
                return Err(io::Error::last_os_error().into());
            }
            let target = Box::new(MaximizeTarget {
                window: window.clone(),
                hovered: std::cell::Cell::new(false),
            });
            let data = Box::into_raw(target);
            if SetWindowSubclass(button, Some(caption_proc), 1, data as usize) == 0 {
                let error = io::Error::last_os_error();
                drop(Box::from_raw(data));
                DestroyWindow(button);
                return Err(error.into());
            }
        }
        if SetWindowPos(
            button,
            HWND_TOP,
            left,
            top,
            right - left,
            bottom - top,
            SWP_NOACTIVATE | SWP_SHOWWINDOW,
        ) == 0
        {
            return Err(io::Error::last_os_error().into());
        }
    }
    Ok(())
}

pub(super) fn create(window: &WebviewWindow) -> Result<Surface, Box<dyn std::error::Error>> {
    let front = window.hwnd()?.0 as isize;
    let back = unsafe {
        CreateWindowExW(
            WS_EX_NOACTIVATE | WS_EX_TOOLWINDOW,
            w!("STATIC"),
            null(),
            WS_POPUP | WS_CLIPCHILDREN | windows_sys::Win32::System::SystemServices::SS_BLACKRECT,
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
