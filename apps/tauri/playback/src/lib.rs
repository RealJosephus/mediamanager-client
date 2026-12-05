use libmpv2_sys as mpv;
use raw_window_handle::{HasWindowHandle, RawWindowHandle};
use std::ffi::{CStr, CString};
use std::ptr::{self, NonNull};

/// Owns the mpv core and its video child for the lifetime of the host surface.
pub struct NativePlayer<S> {
    core: NonNull<mpv::mpv_handle>,
    _surface: S,
}

#[derive(Debug)]
pub struct PlaybackStatus {
    pub video_output: Option<String>,
    pub position: Option<f64>,
    pub duration: Option<f64>,
    pub width: Option<u32>,
    pub height: Option<u32>,
    pub paused: bool,
    pub idle: bool,
    pub ended: bool,
}

#[derive(Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PlaybackStatistics {
    pub output: Option<String>,
    pub context: Option<String>,
    pub hardware_decoder: Option<String>,
    pub media_type: Option<String>,
    pub video_codec: Option<String>,
    pub stereo_mode: Option<String>,
    #[cfg(any(target_os = "linux", target_os = "android"))]
    pub hevc_views: Option<String>,
    #[cfg(any(target_os = "linux", target_os = "android"))]
    pub projection: Option<String>,
    #[cfg(any(target_os = "linux", target_os = "android"))]
    pub projection_pose: Option<[f64; 3]>,
    #[cfg(any(target_os = "linux", target_os = "android"))]
    pub cube_padding: Option<u32>,
    pub subtitle_track: Option<u32>,
    pub transfer: Option<String>,
    pub width: Option<u32>,
    pub height: Option<u32>,
    pub display_aspect: Option<f64>,
    pub source_fps: Option<f64>,
    pub dropped: Option<u64>,
    pub seekable: Option<bool>,
}

fn check(code: i32) -> Result<(), String> {
    if code < 0 {
        Err(mpv::mpv_error_str(code).to_owned())
    } else {
        Ok(())
    }
}

impl<S: HasWindowHandle> NativePlayer<S> {
    pub fn attach(surface: S, allow_software_gpu: bool) -> Result<Self, String> {
        let id = match surface.window_handle().map_err(|e| e.to_string())?.as_raw() {
            RawWindowHandle::Xlib(window) => window.window.to_string(),
            RawWindowHandle::Xcb(window) => window.window.get().to_string(),
            RawWindowHandle::Win32(window) => window.hwnd.get().to_string(),
            _ => return Err("Unsupported native video surface".into()),
        };
        Self::create(surface, id, "auto", allow_software_gpu)
    }
}

impl<S> NativePlayer<S> {
    /// Attaches Android/EGL to a Java Surface held by the caller.
    ///
    /// # Safety
    /// Both references must be live JNI global references owned by `surface`. The process
    /// must have registered its Java VM with FFmpeg before calling this method.
    #[cfg(target_os = "android")]
    pub unsafe fn attach_android(
        surface: S,
        reference: NonNull<std::ffi::c_void>,
        subtitle_surface: Option<NonNull<std::ffi::c_void>>,
        allow_software_gpu: bool,
    ) -> Result<Self, String> {
        let player = Self::create(
            surface,
            (reference.as_ptr() as usize).to_string(),
            "android",
            allow_software_gpu,
        )?;
        if let Some(subtitles) = subtitle_surface {
            player.command(&[
                "set",
                "android-subtitle-wid",
                &(subtitles.as_ptr() as usize).to_string(),
            ])?;
        }
        Ok(player)
    }

    /// Creates a gpu-next renderer for a caller-owned CAMetalLayer.
    ///
    /// # Safety
    /// The layer must belong to `surface` and remain valid until `surface` is dropped.
    #[cfg(any(target_os = "macos", target_os = "ios", target_os = "tvos"))]
    pub unsafe fn attach_metal(
        surface: S,
        layer: NonNull<std::ffi::c_void>,
        allow_software_gpu: bool,
    ) -> Result<Self, String> {
        Self::create(
            surface,
            (layer.as_ptr() as usize).to_string(),
            "moltenvk",
            allow_software_gpu,
        )
    }

    /// Creates a Vulkan renderer on a caller-owned Wayland subsurface.
    ///
    /// # Safety
    /// `host` must point to a live mm_wayland_host from surface.h, owned by `surface`.
    #[cfg(target_os = "linux")]
    pub unsafe fn attach_wayland(
        surface: S,
        host: NonNull<std::ffi::c_void>,
        allow_software_gpu: bool,
    ) -> Result<Self, String> {
        Self::create(
            surface,
            (host.as_ptr() as usize).to_string(),
            "wayland-embed",
            allow_software_gpu,
        )
    }

    fn create(
        surface: S,
        id: String,
        context: &str,
        allow_software_gpu: bool,
    ) -> Result<Self, String> {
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
            #[cfg(any(target_os = "macos", target_os = "ios", target_os = "tvos"))]
            (c"gpu-api", "vulkan"),
            (c"gpu-context", context),
            #[cfg(windows)]
            (c"gpu-api", "d3d11"),
            #[cfg(windows)]
            (
                c"d3d11-warp",
                if allow_software_gpu { "auto" } else { "no" },
            ),
            (c"hwdec", "auto-safe"),
            (c"gpu-sw", if allow_software_gpu { "yes" } else { "no" }),
            (c"config", "no"),
            (c"keep-open", "yes"),
            (c"sub-color", "#E5E5EA"),
            (c"load-scripts", "no"),
            (c"osc", "no"),
            (c"input-default-bindings", "no"),
        ] {
            let value = CString::new(value).map_err(|e| e.to_string())?;
            let code =
                unsafe { mpv::mpv_set_option_string(core.as_ptr(), name.as_ptr(), value.as_ptr()) };
            if code == mpv::mpv_error_MPV_ERROR_OPTION_NOT_FOUND
                && (name == c"osc" || name == c"load-scripts")
            {
                continue;
            }
            check(code).map_err(|error| format!("{}: {error}", name.to_string_lossy()))?;
        }
        #[cfg(any(target_os = "ios", target_os = "tvos"))]
        if let Ok(path) = std::env::var("MEDIAMANAGER_MPV_LOG") {
            let path = CString::new(path).map_err(|e| e.to_string())?;
            check(unsafe {
                mpv::mpv_set_option_string(core.as_ptr(), c"log-file".as_ptr(), path.as_ptr())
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

    pub fn open_at(&self, source: &str, seconds: f64, paused: bool) -> Result<(), String> {
        if !seconds.is_finite() || seconds < 0.0 {
            return Err("Invalid playback position".into());
        }
        self.set_paused(paused)?;
        self.command(&[
            "loadfile",
            source,
            "replace",
            "-1",
            &format!("start={seconds:.6}"),
        ])
    }

    #[cfg(target_os = "android")]
    pub fn resize_android(&self, width: i32, height: i32) -> Result<(), String> {
        if width <= 0 || height <= 0 {
            return Err("Invalid surface size".into());
        }
        self.command(&["set", "android-surface-size", &format!("{width}x{height}")])
    }

    /// Map HDR into a 100-nit sRGB surface, preserving colors within Rec. 709.
    pub fn tone_map_to_srgb(&self) -> Result<(), String> {
        for (name, value) in [
            ("target-prim", "bt.709"),
            ("target-trc", "srgb"),
            ("target-peak", "100"),
            ("tone-mapping", "bt.2390"),
            ("gamut-mapping-mode", "relative"),
        ] {
            self.command(&["set", name, value])?;
        }
        // Keep the source chromaticity through the tone curve. The relative gamut map
        // then handles colors outside the display primaries.
        for option in ["film_strength=0", "lut3d_size_C=64"] {
            self.command(&["change-list", "libplacebo-opts", "append", option])?;
        }
        Ok(())
    }

    #[cfg(target_os = "android")]
    pub fn configure_spatial_subtitles(
        &self,
        track: i32,
        width: i32,
        height: i32,
    ) -> Result<(), String> {
        if track <= 0 || width <= 0 || height <= 0 {
            return Err("Invalid spatial subtitle track or canvas size".into());
        }
        self.command(&["set", "android-subtitle-size", &format!("{width}x{height}")])?;
        self.command(&["set", "sid", &track.to_string()])
    }

    #[cfg(target_os = "android")]
    pub fn set_android_video_output(&self, direct: bool) -> Result<(), String> {
        let (output, decoder, previous_decoder) = if direct {
            ("mediacodec_embed", "mediacodec", "auto-safe")
        } else {
            ("gpu-next", "auto-safe", "mediacodec")
        };
        // mpv rebuilds the video chain on the existing timeline and keeps the selected audio track.
        self.command(&["set", "hwdec", decoder])?;
        if let Err(error) = self.command(&["set", "vo", output]) {
            self.command(&["set", "hwdec", previous_decoder])?;
            return Err(error);
        }
        Ok(())
    }

    pub fn set_paused(&self, paused: bool) -> Result<(), String> {
        self.command(&["set", "pause", if paused { "yes" } else { "no" }])
    }

    /// Switch the existing video chain without interrupting the audio or reopening the document.
    ///
    /// # Safety
    /// The caller owns the AVSampleBufferDisplayLayer and its timebase until the output is removed.
    #[cfg(any(target_os = "ios", target_os = "tvos"))]
    pub unsafe fn set_apple_sample_output(
        &self,
        layer: Option<NonNull<std::ffi::c_void>>,
    ) -> Result<(), String> {
        if let Some(layer) = layer {
            self.command(&[
                "set",
                "vo-avsamplebuffer-layer",
                &(layer.as_ptr() as usize).to_string(),
            ])?;
            self.command(&["set", "vo", "avsamplebuffer"])
        } else {
            self.command(&["set", "vo", "gpu-next"])
        }
    }

    /// Configure an idle player to pack two HEVC views into a full-width stereo frame.
    #[cfg(any(target_os = "linux", target_os = "android"))]
    pub fn enable_hevc_stereo(&self) -> Result<(), String> {
        self.command(&["set", "hwdec", "no"])?;
        self.command(&["set", "vd-lavc-stereo-views", "yes"])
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

    pub fn statistics(&self) -> PlaybackStatistics {
        #[cfg(any(target_os = "linux", target_os = "android"))]
        let projection = self.property(c"current-tracks/video/demux-projection");
        #[cfg(any(target_os = "linux", target_os = "android"))]
        let projection_pose = projection.as_ref().and_then(|_| {
            let angle = |name| {
                self.property(name)?
                    .parse::<f64>()
                    .ok()
                    .filter(|v| v.is_finite())
            };
            Some([
                angle(c"current-tracks/video/demux-projection-yaw")?,
                angle(c"current-tracks/video/demux-projection-pitch")?,
                angle(c"current-tracks/video/demux-projection-roll")?,
            ])
        });
        PlaybackStatistics {
            output: self.property(c"current-vo"),
            context: self.property(c"current-gpu-context"),
            hardware_decoder: self.property(c"hwdec-current"),
            media_type: self.property(c"file-format"),
            video_codec: self.property(c"current-tracks/video/codec"),
            stereo_mode: self.property(c"video-params/stereo-in"),
            #[cfg(any(target_os = "linux", target_os = "android"))]
            hevc_views: self.property(c"current-tracks/video/demux-hevc-views"),
            #[cfg(any(target_os = "linux", target_os = "android"))]
            projection,
            #[cfg(any(target_os = "linux", target_os = "android"))]
            projection_pose,
            #[cfg(any(target_os = "linux", target_os = "android"))]
            cube_padding: self
                .property(c"current-tracks/video/demux-cubemap-padding")
                .and_then(|v| v.parse().ok()),
            subtitle_track: self
                .property(c"current-tracks/sub/id")
                .and_then(|v| v.parse().ok()),
            transfer: self.property(c"video-params/gamma"),
            width: self.property(c"width").and_then(|v| v.parse().ok()),
            height: self.property(c"height").and_then(|v| v.parse().ok()),
            display_aspect: self
                .property(c"video-params/aspect")
                .and_then(|value| value.parse::<f64>().ok())
                .filter(|aspect| aspect.is_finite() && *aspect > 0.0),
            source_fps: self
                .property(c"container-fps")
                .and_then(|v| v.parse::<f64>().ok())
                .filter(|rate| rate.is_finite() && *rate > 0.0),
            dropped: self
                .property(c"frame-drop-count")
                .and_then(|v| v.parse().ok()),
            seekable: self.property(c"seekable").map(|value| value == "yes"),
        }
    }

    /// mpv accepts loadfile before it has opened the stream. Read the resulting decoder error.
    pub fn take_error(&mut self) -> Option<String> {
        let mut last = None;
        loop {
            let event = unsafe { &*mpv::mpv_wait_event(self.core.as_ptr(), 0.0) };
            if event.event_id == mpv::mpv_event_id_MPV_EVENT_NONE {
                return last;
            }
            if event.event_id == mpv::mpv_event_id_MPV_EVENT_START_FILE {
                last = None;
            }
            if event.event_id == mpv::mpv_event_id_MPV_EVENT_END_FILE {
                let end = unsafe { &*event.data.cast::<mpv::mpv_event_end_file>() };
                if end.reason == mpv::mpv_end_file_reason_MPV_END_FILE_REASON_ERROR {
                    last = Some(mpv::mpv_error_str(end.error).to_owned());
                }
            }
        }
    }

    pub fn status(&self) -> PlaybackStatus {
        PlaybackStatus {
            video_output: self.property(c"current-vo"),
            position: self.property(c"time-pos").and_then(|v| v.parse().ok()),
            duration: self.property(c"duration").and_then(|v| v.parse().ok()),
            width: self.property(c"width").and_then(|v| v.parse().ok()),
            height: self.property(c"height").and_then(|v| v.parse().ok()),
            paused: self.property(c"pause").as_deref() == Some("yes"),
            idle: self.property(c"idle-active").as_deref() == Some("yes"),
            ended: self.property(c"eof-reached").as_deref() == Some("yes"),
        }
    }
}

impl<S> Drop for NativePlayer<S> {
    fn drop(&mut self) {
        // Join the core and its VO threads before the caller can release the native window.
        unsafe { mpv::mpv_terminate_destroy(self.core.as_ptr()) };
    }
}
