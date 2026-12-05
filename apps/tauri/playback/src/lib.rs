use libmpv2_sys as mpv;
use raw_window_handle::{RawWindowHandle, WindowHandle};
use std::ffi::{CStr, CString};
use std::ptr::{self, NonNull};

/// Owns the mpv core and its video child for the lifetime of the host surface.
pub struct NativePlayer<'a> {
    core: NonNull<mpv::mpv_handle>,
    _surface: WindowHandle<'a>,
}

#[derive(Debug)]
pub struct PlaybackStatus {
    pub video_output: Option<String>,
    pub position: Option<f64>,
    pub width: Option<u32>,
    pub height: Option<u32>,
    pub paused: bool,
    pub idle: bool,
}

fn check(code: i32) -> Result<(), String> {
    if code < 0 {
        Err(mpv::mpv_error_str(code).to_owned())
    } else {
        Ok(())
    }
}

impl<'a> NativePlayer<'a> {
    pub fn attach(surface: WindowHandle<'a>, allow_software_gpu: bool) -> Result<Self, String> {
        let id = match surface.as_raw() {
            RawWindowHandle::Xlib(window) => window.window.to_string(),
            RawWindowHandle::Xcb(window) => window.window.get().to_string(),
            RawWindowHandle::Win32(window) => window.hwnd.get().to_string(),
            _ => return Err("Unsupported native video surface".into()),
        };
        // A newly created handle is owned immediately, including when an option or initialization fails.
        let core =
            NonNull::new(unsafe { mpv::mpv_create() }).ok_or("Cannot create the mpv core")?;
        let player = Self {
            core,
            _surface: surface,
        };
        for (name, value) in [
            (c"wid", id.as_str()),
            (c"vo", "gpu-next"),
            (c"hwdec", "auto-safe"),
            (c"gpu-sw", if allow_software_gpu { "yes" } else { "no" }),
            (c"config", "no"),
            (c"load-scripts", "no"),
            (c"osc", "no"),
            (c"input-default-bindings", "no"),
        ] {
            let value = CString::new(value).map_err(|e| e.to_string())?;
            check(unsafe {
                mpv::mpv_set_option_string(core.as_ptr(), name.as_ptr(), value.as_ptr())
            })?;
        }
        check(unsafe { mpv::mpv_initialize(core.as_ptr()) })?;
        Ok(player)
    }

    fn command(&self, args: &[&str]) -> Result<(), String> {
        let strings = args
            .iter()
            .map(|arg| CString::new(*arg))
            .collect::<Result<Vec<_>, _>>()
            .map_err(|e| e.to_string())?;
        let mut argv: Vec<_> = strings.iter().map(|arg| arg.as_ptr()).collect();
        argv.push(ptr::null());
        check(unsafe { mpv::mpv_command(self.core.as_ptr(), argv.as_mut_ptr()) })
    }

    pub fn open(&self, source: &str) -> Result<(), String> {
        self.command(&["loadfile", source, "replace"])
    }

    pub fn set_paused(&self, paused: bool) -> Result<(), String> {
        self.command(&["set", "pause", if paused { "yes" } else { "no" }])
    }

    pub fn seek(&self, seconds: f64) -> Result<(), String> {
        if !seconds.is_finite() || seconds < 0.0 {
            return Err("Invalid playback position".into());
        }
        self.command(&["seek", &seconds.to_string(), "absolute+exact"])
    }

    pub fn stop(&self) -> Result<(), String> {
        self.command(&["stop"])
    }

    fn property(&self, name: &CStr) -> Option<String> {
        let value = NonNull::new(unsafe {
            mpv::mpv_get_property_string(self.core.as_ptr(), name.as_ptr())
        })?;
        let text = unsafe { CStr::from_ptr(value.as_ptr()) }
            .to_string_lossy()
            .into_owned();
        unsafe { mpv::mpv_free(value.as_ptr().cast()) };
        Some(text)
    }

    pub fn version(&self) -> Option<String> {
        self.property(c"mpv-version")
    }

    pub fn status(&self) -> PlaybackStatus {
        PlaybackStatus {
            video_output: self.property(c"current-vo"),
            position: self.property(c"time-pos").and_then(|v| v.parse().ok()),
            width: self.property(c"width").and_then(|v| v.parse().ok()),
            height: self.property(c"height").and_then(|v| v.parse().ok()),
            paused: self.property(c"pause").as_deref() == Some("yes"),
            idle: self.property(c"idle-active").as_deref() == Some("yes"),
        }
    }
}

impl Drop for NativePlayer<'_> {
    fn drop(&mut self) {
        // Join the core and its VO threads before the caller can release the native window.
        unsafe { mpv::mpv_terminate_destroy(self.core.as_ptr()) };
    }
}
