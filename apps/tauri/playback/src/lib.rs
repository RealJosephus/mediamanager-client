use libmpv2_sys as mpv;
use raw_window_handle::{HasWindowHandle, RawWindowHandle};
use std::cell::{Cell, RefCell};
use std::ffi::{CStr, CString};
use std::ptr::{self, NonNull};
use std::sync::atomic::{AtomicU64, Ordering};

static NEXT_TRACK_REVISION: AtomicU64 = AtomicU64::new(1);
mod clock;
mod foreground_mask;
mod levels;
mod library_audio;
mod library_subtitles;
mod music_queue;
mod playback_filters;
mod renditions;
mod shaders;
mod subtitle_fonts;
mod subtitle_pair;
mod timeline;
pub use clock::PlaybackClock;
pub use levels::PlaybackLevels;
pub use playback_filters::FilterKind;
pub use renditions::Manifest;
#[cfg(target_os = "android")]
pub use subtitle_fonts::FontLease;
pub use subtitle_pair::SubtitleLayout;

#[derive(Clone, Copy)]
struct PausedPicture {
    target: f64,
    // The settled video clock before a subtitle change. Consume once.
    verify_after_restart: Option<f64>,
}

/// Owns the mpv core and its video child for the lifetime of the host surface.
pub struct NativePlayer<S> {
    core: NonNull<mpv::mpv_handle>,
    track_revision: Cell<u64>,
    presentation_delay: Cell<f64>,
    previews: RefCell<timeline::Previews>,
    paused_audio_seek: Cell<Option<f64>>,
    paused_open: Cell<Option<(i64, f64)>>,
    paused_picture: Cell<Option<PausedPicture>>,
    playlist_entry: Cell<i64>,
    music_mode: Cell<bool>,
    #[cfg(target_os = "android")]
    android_passthrough: RefCell<Option<String>>,
    queued_music: Cell<Option<(i64, u64)>>,
    music_from: Cell<Option<u64>>,
    mask_assets: Option<foreground_mask::MaskAssets>,
    pending_error: RefCell<Option<String>>,
    opening_http_status: Cell<Option<u16>>,
    shader_files: RefCell<Option<tempfile::TempDir>>,
    subtitle_fonts: RefCell<subtitle_fonts::FontSet>,
    shaders_active: Cell<bool>,
    shader_frame_ready: Cell<bool>,
    #[cfg(any(windows, target_os = "linux", target_os = "macos"))]
    shader_adapter: RefCell<Option<String>>,
    filters: RefCell<playback_filters::Filters>,
    filter_build: std::cell::OnceCell<Option<Vec<String>>>,
    _surface: S,
}

#[derive(Debug)]
pub struct PlaybackStatus {
    #[cfg(any(
        target_os = "android",
        target_os = "macos",
        target_os = "ios",
        target_os = "tvos"
    ))]
    pub display_aspect: Option<f64>,
    pub levels: PlaybackLevels,
    pub track_revision: u64,
    pub subtitle_collision: bool,
    pub subtitle_rows: u32,
    pub music_from: Option<u64>,
    pub video_mask_providers: Vec<String>,
    pub video_shader_available: bool,
    #[cfg(target_os = "macos")]
    pub seeking: bool,
    pub buffering: bool,
    pub video_output: Option<String>,
    pub playback_filters: Vec<FilterKind>,
    pub position: Option<f64>,
    pub duration: Option<f64>,
    pub seekable: bool,
    pub width: Option<u32>,
    pub height: Option<u32>,
    pub paused: bool,
    pub idle: bool,
    pub ended: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum TrackKind {
    Audio,
    Subtitle,
    Secondary,
}

/// Options that have to take effect on the first frame of a new playlist entry.
#[derive(Default)]
pub struct PlaybackOptions {
    pub levels: PlaybackLevels,
    pub media_referrer: Option<String>,
    pub site_request: Option<SiteRequest>,
    pub source_plugin_id: Option<String>,
    pub local_recovery: Option<String>,
    pub presentation_delay: std::time::Duration,
    pub audio_delay_ms: f64,
    pub subtitle_delay_ms: f64,
    pub protected: bool,
}

/// Only the owning WebView can supply these values. Scope them to one
/// playlist entry (including its external video), never to the mpv instance.
pub struct SiteRequest {
    pub page: url::Url,
    pub user_agent: String,
    pub language: Option<String>,
    pub video: Option<url::Url>,
}

impl SiteRequest {
    fn options(&self) -> Result<String, String> {
        let page = &self.page;
        if page.scheme() != "https"
            || !page.username().is_empty()
            || page.password().is_some()
            || page.port().is_some()
            || page.host_str().is_none()
            || page.path().len() > 2048
            || self.user_agent.is_empty()
            || self.user_agent.len() > 2048
            || !self.user_agent.bytes().all(|c| (32..=126).contains(&c))
        {
            return Err("Invalid site request".into());
        }
        let origin = page.origin().ascii_serialization();
        // Never forward the query, fragment, cookies, or arbitrary page-supplied headers.
        let path = page.path().replace(',', "%2C");
        let mut fields = format!("Referer: {origin}{path},Origin: {origin}");
        if let Some(language) = &self.language {
            if language.is_empty()
                || language.len() > 2304
                || !language
                    .bytes()
                    .all(|c| c.is_ascii_alphanumeric() || b"-, ;=.".contains(&c))
            {
                return Err("Invalid site language".into());
            }
            fields.push_str(",Accept-Language: ");
            fields.push_str(&language.replace(',', "\\,"));
        }
        // Length-quote values in loadfile's key/value list. The header list
        // itself interprets escaped commas (e.g. a second preferred language).
        Ok(format!(
            ",user-agent=%{}%{},http-header-fields=%{}%{}",
            self.user_agent.len(),
            self.user_agent,
            fields.len(),
            fields
        ))
    }
}

// Only the packaged source ID crosses the bridge. Keep the value local to
// the playlist entry so opening another source restores mpv's default.
fn media_user_agent(source: &str) -> Option<&'static str> {
    const AGENTS: &[(&str, &str)] = include!(concat!(env!("OUT_DIR"), "/media_agents.rs"));
    AGENTS
        .iter()
        .find_map(|&(id, agent)| (id == source).then_some(agent))
}

fn track_delay_seconds(milliseconds: f64) -> Result<f64, String> {
    if !milliseconds.is_finite() || milliseconds.abs() > 100_000.0 {
        return Err("Invalid playback track delay".into());
    }
    Ok(milliseconds / 1000.0)
}

/// The first mpv ID groups a file's sibling channels within this revision.
/// The filename can carry a signed grant and must not enter the track list.
#[derive(Debug, Clone, Copy, serde::Serialize)]
pub struct SamiChannel {
    pub group: u32,
    pub channel: u32,
}

#[derive(Debug, serde::Serialize)]
pub struct PlaybackTrack {
    pub kind: TrackKind,
    pub id: u32,
    pub title: Option<String>,
    pub language: Option<String>,
    pub selected: bool,
    #[serde(rename = "selectedSecondary")]
    pub selected_secondary: bool,
    pub forced: bool,
    #[serde(rename = "sourceIndex", skip_serializing_if = "Option::is_none")]
    pub source_index: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub sami: Option<SamiChannel>,
}

#[derive(Debug, serde::Serialize)]
pub struct PlaybackTracks {
    pub revision: u64,
    pub tracks: Vec<PlaybackTrack>,
    #[serde(rename = "audioDelayMs", skip_serializing_if = "Option::is_none")]
    pub audio_delay_ms: Option<i32>,
    #[serde(rename = "subtitleDelayMs", skip_serializing_if = "Option::is_none")]
    pub subtitle_delay_ms: Option<i32>,
    #[serde(
        rename = "secondarySubtitleDelayMs",
        skip_serializing_if = "Option::is_none"
    )]
    pub secondary_subtitle_delay_ms: Option<i32>,
    #[serde(rename = "subtitleLayout")]
    pub subtitle_layout: SubtitleLayout,
    #[serde(rename = "subtitleCollision")]
    pub subtitle_collision: bool,
    #[serde(rename = "subtitleRows")]
    pub subtitle_rows: u32,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub manifest: Option<Manifest>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub chapters: Vec<PlaybackChapter>,
}

#[derive(Debug, serde::Deserialize, serde::Serialize)]
pub struct PlaybackChapter {
    #[serde(rename(deserialize = "time"))]
    pub start: f64,
    #[serde(default)]
    pub title: String,
}

#[derive(Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PlaybackStatistics {
    pub output: Option<String>,
    pub audio_output: Option<String>,
    pub audio_codec: Option<String>,
    pub audio_format: Option<String>,
    #[cfg(target_os = "android")]
    pub audio_delay_us: Option<i64>,
    #[cfg(target_os = "android")]
    pub subtitle_delay_us: Option<i64>,
    pub context: Option<String>,
    pub hardware_decoder: Option<String>,
    pub media_type: Option<String>,
    pub video_codec: Option<String>,
    #[cfg(target_os = "android")]
    pub dolby_vision_profile: Option<u8>,
    #[cfg(target_os = "android")]
    pub dolby_vision_level: Option<u8>,
    pub stereo_mode: Option<String>,
    #[cfg(any(target_os = "linux", target_os = "android"))]
    pub hevc_views: Option<String>,
    #[cfg(target_os = "android")]
    pub mvc_views: Option<String>,
    #[cfg(any(target_os = "linux", target_os = "android"))]
    pub projection: Option<String>,
    #[cfg(any(target_os = "linux", target_os = "android"))]
    pub projection_pose: Option<[f64; 3]>,
    #[cfg(any(target_os = "linux", target_os = "android"))]
    pub cube_padding: Option<u32>,
    pub subtitle_track: Option<u32>,
    pub transfer: Option<String>,
    #[cfg(target_os = "android")]
    pub rotation: Option<i32>,
    pub color_matrix: Option<String>,
    pub color_levels: Option<String>,
    pub color_primaries: Option<String>,
    pub width: Option<u32>,
    pub height: Option<u32>,
    pub display_aspect: Option<f64>,
    #[cfg(target_os = "android")]
    pub pixel_aspect: Option<f64>,
    pub source_fps: Option<f64>,
    #[cfg(target_os = "android")]
    pub video_pts: Option<f64>,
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
    pub fn surface(&self) -> &S {
        &self._surface
    }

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
            (reference.as_ptr() as usize as i64).to_string(),
            "android",
            allow_software_gpu,
        )?;
        if let Some(subtitles) = subtitle_surface {
            player.command(&[
                "set",
                "android-subtitle-wid",
                &(subtitles.as_ptr() as usize as i64).to_string(),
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
            (layer.as_ptr() as usize as i64).to_string(),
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
            (host.as_ptr() as usize as i64).to_string(),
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
            track_revision: Cell::new(0),
            presentation_delay: Cell::new(0.0),
            previews: RefCell::default(),
            paused_audio_seek: Cell::new(None),
            paused_open: Cell::new(None),
            paused_picture: Cell::new(None),
            playlist_entry: Cell::new(-1),
            music_mode: Cell::new(false),
            #[cfg(target_os = "android")]
            android_passthrough: RefCell::default(),
            queued_music: Cell::new(None),
            music_from: Cell::new(None),
            mask_assets: None,
            pending_error: RefCell::new(None),
            opening_http_status: Cell::new(None),
            shader_files: RefCell::new(None),
            subtitle_fonts: RefCell::default(),
            shaders_active: Cell::new(false),
            shader_frame_ready: Cell::new(false),
            #[cfg(any(windows, target_os = "linux", target_os = "macos"))]
            shader_adapter: RefCell::new(None),
            filters: RefCell::default(),
            filter_build: std::cell::OnceCell::new(),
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
            (c"secondary-sub-ass-override", "no"),
            (c"load-scripts", "no"),
            (c"osc", "no"),
            (c"input-default-bindings", "no"),
            (c"tls-verify", "yes"),
            // Only the private relay token enters libmpv. Origin TLS stays
            // end-to-end for video, HLS, external audio and subtitle tracks.
            (c"http-proxy", mediamanager_outbound::bridge()?),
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
        if let Ok(path) = std::env::var("MEDIAMANAGER_MPV_LOG") {
            let path = CString::new(path).map_err(|e| e.to_string())?;
            check(unsafe {
                mpv::mpv_set_option_string(core.as_ptr(), c"log-file".as_ptr(), path.as_ptr())
            })?;
        }
        #[cfg(all(windows, debug_assertions))]
        if std::env::var("MEDIAMANAGER_TEST_NULL_AUDIO").as_deref() == Ok("1") {
            for (name, value) in [
                (c"ao", c"null"),
                (c"ao-null-buffer", c"0.03"),
                (c"ao-null-outburst", c"64"),
            ] {
                check(unsafe {
                    mpv::mpv_set_option_string(core.as_ptr(), name.as_ptr(), value.as_ptr())
                })?;
            }
        }
        #[cfg(any(windows, target_os = "linux", target_os = "macos"))]
        unsafe {
            mpv::mpv_request_log_messages(core.as_ptr(), c"v".as_ptr());
        }
        #[cfg(not(any(windows, target_os = "linux", target_os = "macos")))]
        unsafe {
            mpv::mpv_request_log_messages(core.as_ptr(), c"warn".as_ptr());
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
        self.leave_music_mode()?;
        self.drain_events();
        self.command(&[
            "loadfile",
            source,
            "replace",
            "-1",
            "aid=auto,sid=auto,secondary-sid=no,audio-delay=0,sub-delay=0,secondary-sub-delay=0,speed=1,volume=100,mute=no",
        ])?;
        self.presentation_delay.set(0.0);
        self.set_track_revision(0);
        // mpv keeps pause across stop and playlist replacement. Open the new
        // title before resuming so the previous title cannot play again.
        if let Err(error) = self.set_paused(false) {
            let _ = self.stop();
            return Err(error);
        }
        Ok(())
    }

    pub fn open_at(&self, source: &str, seconds: f64, paused: bool) -> Result<(), String> {
        self.open_at_with_tracks(source, seconds, paused, None, None)
    }

    pub fn open_at_with_tracks(
        &self,
        source: &str,
        seconds: f64,
        paused: bool,
        audio: Option<u32>,
        subtitle: Option<u32>,
    ) -> Result<(), String> {
        self.open_at_with_options(
            source,
            seconds,
            paused,
            audio,
            subtitle,
            PlaybackOptions::default(),
        )
    }

    pub fn open_protected_at(
        &self,
        source: &str,
        seconds: f64,
        paused: bool,
        audio: Option<u32>,
        subtitle: Option<u32>,
    ) -> Result<(), String> {
        self.open_at_with_options(
            source,
            seconds,
            paused,
            audio,
            subtitle,
            PlaybackOptions {
                protected: true,
                ..Default::default()
            },
        )
    }

    pub fn open_at_with_options(
        &self,
        source: &str,
        seconds: f64,
        paused: bool,
        audio: Option<u32>,
        subtitle: Option<u32>,
        entry: PlaybackOptions,
    ) -> Result<(), String> {
        if !seconds.is_finite() || seconds < 0.0 {
            return Err("Invalid playback position".into());
        }
        let delay = entry.presentation_delay.as_secs_f64();
        let audio_delay = track_delay_seconds(entry.audio_delay_ms)? + delay;
        let subtitle_delay = track_delay_seconds(entry.subtitle_delay_ms)? + delay;
        let mut options = format!(
            "start={seconds:.6},audio-delay={audio_delay},sub-delay={subtitle_delay},secondary-sub-delay={delay},secondary-sid=no,{}",
            entry.levels.options()?
        );
        if let Some(video) = entry
            .site_request
            .as_ref()
            .and_then(|site| site.video.as_ref())
        {
            // Let mpv open both tracks on its playback thread. Synchronous
            // video-add would block the event loop for the entire CDN request.
            if !matches!(video.scheme(), "https" | "http")
                || !video.has_host()
                || !video.username().is_empty()
                || video.password().is_some()
                || video.fragment().is_some()
                || video.as_str().len() > 32768
                || video.as_str() == source
            {
                return Err("Invalid site video".into());
            }
            options.push_str(&format!(
                ",vid=1,external-files-append=%{}%{}",
                video.as_str().len(),
                video
            ));
        } else {
            options.push_str(",vid=auto");
        }
        if entry.protected {
            options.push_str(",foreground-mask-protected=yes");
        }
        // Only fixed, file-local options. Never accept arbitrary mpv flags or
        // change the next title's decoder, audio route or format probing.
        match entry.local_recovery.as_deref().unwrap_or_default() {
            "" => {}
            "software" => options.push_str(",hwdec=no"),
            "stereo" => options.push_str(",audio-spdif=,audio-channels=stereo"),
            "hls" => options.push_str(",demuxer=lavf,demuxer-lavf-format=hls"),
            _ => return Err("Invalid playback recovery".into()),
        }
        if let Some(request) = &entry.site_request {
            if entry.media_referrer.is_some() || entry.source_plugin_id.is_some() {
                return Err("Invalid site playback".into());
            }
            options.push_str(&request.options()?);
        } else if let Some(agent) = entry.source_plugin_id.as_deref().and_then(media_user_agent) {
            options.push_str(&format!(",user-agent={agent}"));
        }
        if let Some(origin) = entry.media_referrer.as_deref().filter(|s| !s.is_empty()) {
            let url = url::Url::parse(origin).map_err(|_| "Invalid media referrer")?;
            if url.scheme() != "https"
                || url.origin().ascii_serialization() != origin
                || !origin
                    .bytes()
                    .all(|c| c.is_ascii_alphanumeric() || b"-.:/[]".contains(&c))
            {
                return Err("Invalid media referrer".into());
            }
            // mpv can restore an unset string option as an empty string.
            // stream_lavf would still emit a blank Referer. A restored empty
            // header list emits nothing, including after video-add.
            options.push_str(&format!(",http-header-fields=Referer: {origin}/"));
        }
        if let Some(id) = audio {
            if id == 0 {
                return Err("Invalid audio track".into());
            }
            options.push_str(&format!(",aid={id}"));
        }
        match subtitle {
            Some(0) => options.push_str(",sid=no"),
            Some(id) => options.push_str(&format!(",sid={id}")),
            None => {}
        }
        self.leave_music_mode()?;
        self.set_paused(paused)?;
        self.drain_events();
        self.command(&["loadfile", source, "replace", "-1", &options])?;
        // A replacement surface loads at the last confirmed position. A
        // paused audio decoder may land just before that sample. Keep the
        // requested position tied to this entry, never to its successor.
        self.paused_open.set(if paused && seconds > 0.0 {
            self.property(c"playlist/0/id")
                .and_then(|id| id.parse().ok())
                .map(|id| (id, seconds))
        } else {
            None
        });
        self.presentation_delay.set(delay);
        self.set_track_revision(0);
        Ok(())
    }

    #[cfg(target_os = "android")]
    pub fn resize_android(&self, width: i32, height: i32) -> Result<(), String> {
        if width <= 0 || height <= 0 {
            return Err("Invalid surface size".into());
        }
        self.command(&["set", "android-surface-size", &format!("{width}x{height}")])
    }

    #[cfg(target_os = "android")]
    pub fn configure_headset_surface(&self, width: i32, height: i32) -> Result<(), String> {
        // The XR layers apply the pixel aspect to each eye. Baking bars into
        // the packed texture would apply it twice and shift the eye boundaries.
        self.resize_android(width, height)?;
        self.command(&["set", "keepaspect", "no"])
    }

    #[cfg(target_os = "android")]
    pub fn set_tls_ca_file(&self, path: &str) -> Result<(), String> {
        self.command(&["set", "tls-ca-file", path])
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
    pub fn map_headset_hdr(&self, dolby_vision: bool) -> Result<(), String> {
        if dolby_vision {
            // MediaCodec's output surface does not carry the RPU alongside
            // each decoded picture. Preserve it for gpu-next's Dolby reshape.
            self.command(&["set", "hwdec", "no"])?;
        }
        self.tone_map_to_srgb()
    }

    #[cfg(target_os = "android")]
    pub fn configure_spatial_subtitles(
        &self,
        track: i32,
        width: i32,
        height: i32,
    ) -> Result<(), String> {
        if track < 0 || width <= 0 || height <= 0 {
            return Err("Invalid spatial subtitle track or canvas size".into());
        }
        self.command(&["set", "android-subtitle-size", &format!("{width}x{height}")])?;
        if track == 0 {
            return self.command(&["set", "sid", "no"]);
        }
        self.command(&["set", "sid", &track.to_string()])
    }

    #[cfg(target_os = "android")]
    pub fn set_android_audio_output(&self, aaudio: bool, codecs: &str) -> Result<(), String> {
        if !codecs.is_empty()
            && !codecs
                .split(',')
                .all(|codec| matches!(codec, "ac3" | "eac3" | "dts" | "dts-hd" | "truehd"))
        {
            return Err("Invalid Android passthrough codec".into());
        }
        if self.android_passthrough.borrow().is_none() {
            let drivers = if aaudio {
                "aaudio,audiotrack"
            } else {
                "audiotrack"
            };
            self.command(&["set", "ao", drivers])?;
        }
        self.android_passthrough.replace(Some(codecs.to_owned()));
        // A newly connected receiver must not silently disable the listener's active PCM filters.
        let filtered = self.property(c"af").is_some_and(|af| !af.is_empty())
            || self.property(c"video-sync").as_deref() == Some("display-resample");
        self.apply_android_carrier(!self.music_mode.get() && !filtered)
    }

    #[cfg(target_os = "android")]
    fn apply_android_carrier(&self, allowed: bool) -> Result<(), String> {
        let route = self.android_passthrough.borrow();
        let Some(codecs) = route.as_deref() else {
            return Ok(());
        };
        let selected = if allowed { codecs } else { "" };
        if self.property(c"audio-spdif").as_deref().unwrap_or_default() != selected {
            self.command(&["set", "audio-spdif", selected])?;
        }
        Ok(())
    }

    #[cfg(target_os = "android")]
    pub fn set_android_video_output(&self, direct: bool) -> Result<(), String> {
        if direct {
            self.bypass_filters(true)?;
            self.clear_video_shaders()?;
        }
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
        self.command(&["set", "pause", if paused { "yes" } else { "no" }])?;
        if !paused {
            self.paused_open.set(None);
            self.paused_audio_seek.set(None);
            self.paused_picture.set(None);
        }
        Ok(())
    }

    /// Ask the active decoder about the actual picture format before changing output.
    #[cfg(any(target_os = "macos", target_os = "ios", target_os = "tvos"))]
    pub fn can_output_apple_samples(&self) -> bool {
        self.track_revision.get() != 0
            && !self.music_mode.get()
            && self.property(c"avsamplebuffer-input").as_deref() == Some("yes")
            && self.property(c"current-vo").as_deref() == Some("gpu-next")
            && self.property(c"vo").as_deref() != Some("avsamplebuffer")
            && self.property(c"idle-active").as_deref() == Some("no")
            && self.property(c"eof-reached").as_deref() == Some("no")
    }

    /// Switch the existing video chain without interrupting the audio or reopening the document.
    ///
    /// # Safety
    /// The caller owns the AVSampleBufferDisplayLayer and its timebase until the output is removed.
    #[cfg(any(target_os = "macos", target_os = "ios", target_os = "tvos"))]
    pub unsafe fn set_apple_sample_output(
        &self,
        layer: Option<NonNull<std::ffi::c_void>>,
    ) -> Result<(), String> {
        if let Some(layer) = layer {
            if !self.can_output_apple_samples() {
                return Err("The current video cannot use Apple sample output".into());
            }
            self.bypass_filters(false)?;
            self.clear_video_shaders()?;
            self.command(&[
                "set",
                "vo-avsamplebuffer-layer",
                &(layer.as_ptr() as usize as i64).to_string(),
            ])?;
            if let Err(error) = self.command(&["set", "vo", "avsamplebuffer"]) {
                let _ = self.command(&["set", "vo-avsamplebuffer-layer", "0"]);
                return Err(error);
            }
        } else {
            self.command(&["set", "vo", "gpu-next"])?;
            // The caller can release the layer once the sample output is gone.
            self.command(&["set", "vo-avsamplebuffer-layer", "0"])?;
        }
        Ok(())
    }

    /// Configure an idle player to pack two HEVC views into a full-width stereo frame.
    #[cfg(any(target_os = "linux", target_os = "android"))]
    pub fn enable_hevc_stereo(&self) -> Result<(), String> {
        self.command(&["set", "hwdec", "no"])?;
        self.command(&["set", "vd-lavc-stereo-views", "yes"])
    }

    #[cfg(target_os = "android")]
    pub fn enable_mvc_stereo(&self) -> Result<(), String> {
        self.command(&["set", "hwdec", "no"])?;
        // A transport seek can land in the middle of a Blu-ray extent, past
        // the matching dependent PES. Decode from before the interleave and
        // let mpv discard complete pairs up to the exact presentation time.
        self.command(&["set", "hr-seek-demuxer-offset", "2"])?;
        // A base-only AVC decoder would produce the wrong geometry for the two eye surfaces.
        self.command(&["set", "vd", "h264_mvc,-"])
    }

    pub fn seek(&self, seconds: f64) -> Result<(), String> {
        self.seek_at(None, seconds).map(|_| ())
    }

    /// A preview belongs to the entry that supplied its clock. A gapless
    /// transition can happen before the UI observes the new track revision.
    pub fn seek_on_track(&self, revision: u64, seconds: f64) -> Result<bool, String> {
        self.seek_at(Some(revision), seconds)
    }

    fn seek_at(&self, revision: Option<u64>, seconds: f64) -> Result<bool, String> {
        if !seconds.is_finite() || seconds < 0.0 {
            return Err("Invalid playback position".into());
        }
        self.drain_events();
        if revision.is_some_and(|id| id == 0 || id != self.track_revision.get()) {
            return Ok(false);
        }
        let paused =
            self.track_revision.get() != 0 && self.property(c"pause").as_deref() == Some("yes");
        let paused_audio = paused && self.property(c"current-tracks/video/id").is_none();
        // Changing video-crop itself makes mpv seek to redraw the current
        // picture. Only a timeline change initiated here should undo the
        // rectangle. Invalidate before the command, even at the same PTS.
        self.reset_filter_crop()?;
        self.command(&["seek", &seconds.to_string(), "absolute+exact"])?;
        self.paused_audio_seek.set(paused_audio.then_some(seconds));
        self.paused_picture
            .set((paused && !paused_audio).then_some(PausedPicture {
                target: seconds,
                verify_after_restart: None,
            }));
        Ok(true)
    }

    pub fn stop(&self) -> Result<(), String> {
        self.command(&["stop"])?;
        self.set_track_revision(0);
        self.leave_music_mode()?;
        Ok(())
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

    pub fn hardware_decoder(&self) -> Option<String> {
        self.property(c"hwdec-current")
    }

    #[cfg(target_os = "android")]
    pub fn audio_pts(&self) -> Option<f64> {
        self.property(c"audio-pts")?.parse().ok()
    }

    fn track_entries(&self) -> Vec<PlaybackTrack> {
        let mut tracks = Vec::new();
        if self.track_revision.get() != 0 {
            let count = self
                .property(c"track-list/count")
                .and_then(|v| v.parse::<u32>().ok())
                .unwrap_or(0);
            let audio = self
                .property(c"current-tracks/audio/id")
                .and_then(|v| v.parse::<u32>().ok());
            let [subtitle, secondary] = self.subtitle_pair().unwrap_or_default();
            let mut documents = std::collections::HashMap::new();
            for index in 0..count {
                let field = |key: &str| {
                    self.property(&CString::new(format!("track-list/{index}/{key}")).ok()?)
                };
                let (kind, selected_id) = match field("type").as_deref() {
                    Some("audio") => (TrackKind::Audio, audio),
                    Some("sub") => (TrackKind::Subtitle, Some(subtitle)),
                    _ => continue,
                };
                if let Some(id) = field("id").and_then(|v| v.parse().ok()) {
                    let external = field("external").as_deref() == Some("yes");
                    let sami = if external
                        && kind == TrackKind::Subtitle
                        && field("codec").as_deref() == Some("sami")
                    {
                        field("external-filename").map(|name| {
                            let next = documents.entry(name).or_insert(SamiChannel {
                                group: id,
                                channel: 0,
                            });
                            let row = *next;
                            next.channel += 1;
                            row
                        })
                    } else {
                        None
                    };
                    tracks.push(PlaybackTrack {
                        kind,
                        id,
                        title: field("title"),
                        language: field("lang"),
                        selected: selected_id == Some(id),
                        selected_secondary: kind == TrackKind::Subtitle && secondary == id,
                        forced: field("forced").as_deref() == Some("yes"),
                        sami,
                        source_index: (!external)
                            .then(|| field("ff-index").and_then(|value| value.parse().ok()))
                            .flatten(),
                    });
                }
            }
        }
        tracks
    }

    // The renderer reports 30 top-to-bottom bands in the final output space.
    // A paused decoder may still hold the previous frame after deselection.
    fn subtitle_rows(&self) -> u32 {
        if self.track_revision.get() == 0 || self.music_mode.get() {
            return 0;
        }
        let rows = self
            .property(c"sub-layout-rows")
            .and_then(|value| value.parse::<u32>().ok())
            .filter(|&value| value < (1 << 30))
            .unwrap_or_default();
        if rows != 0 && matches!(self.subtitle_pair(), Ok([p, s]) if p > 0 && s > 0) {
            rows
        } else {
            0
        }
    }

    pub fn tracks(&self) -> PlaybackTracks {
        self.drain_events();
        let revision = self.track_revision.get();
        let mut chapters: Vec<PlaybackChapter> = Vec::new();
        if revision != 0 {
            // mpv returns the entire structured property as JSON in its raw string format.
            chapters = self
                .property(c"chapter-list")
                .and_then(|list| serde_json::from_str(&list).ok())
                .unwrap_or_default();
            chapters.retain(|chapter| chapter.start.is_finite() && chapter.start >= 0.0);
            chapters.sort_by(|a, b| a.start.total_cmp(&b.start));
        }
        let mut tracks = self.track_entries();
        let manifest = self.manifest(&mut tracks);
        let delay_ms = |name| {
            let seconds = self.property(name)?.parse::<f64>().ok()? - self.presentation_delay.get();
            (seconds.is_finite() && seconds.abs() <= 100.000_001)
                .then(|| (seconds * 1000.0).round() as i32)
        };
        PlaybackTracks {
            revision,
            tracks,
            audio_delay_ms: delay_ms(c"audio-delay"),
            subtitle_delay_ms: delay_ms(c"sub-delay"),
            secondary_subtitle_delay_ms: delay_ms(c"secondary-sub-delay"),
            subtitle_layout: self.subtitle_layout(),
            subtitle_collision: self.property(c"sub-layout-collision").as_deref() == Some("yes"),
            subtitle_rows: self.subtitle_rows(),
            manifest,
            chapters,
        }
    }

    pub fn select_track(&self, revision: u64, kind: TrackKind, id: u32) -> Result<(), String> {
        self.drain_events();
        if revision == 0 || self.track_revision.get() != revision {
            return Err("The selected media has changed".into());
        }
        if kind != TrackKind::Audio {
            return self.select_subtitle(revision, kind == TrackKind::Secondary, id);
        }
        if !self
            .track_entries()
            .iter()
            .any(|track| track.kind == kind && track.id == id)
        {
            return Err("The requested track is unavailable".into());
        }
        self.command(&["set", "aid", &id.to_string()])
    }

    fn picture_time(&self, name: &CStr) -> Option<f64> {
        self.property(name)?
            .parse::<f64>()
            .ok()
            .filter(|time| time.is_finite() && *time >= 0.0)
    }

    // Changing sid, vid or its paired aid can move the paused demuxer. Read
    // the picture before the first change, including at the start of a file.
    fn paused_anchor(&self) -> Option<f64> {
        if self.property(c"pause").as_deref() == Some("yes")
            && self.seekable() == Some(true)
            && self.property(c"eof-reached").as_deref() != Some("yes")
        {
            // A decoder can queue a later picture during a track refresh.
            // Never use that transient PTS as the next switch's seek target.
            self.paused_picture
                .get()
                .map(|p| p.target)
                .or_else(|| self.paused_audio_seek.get())
                .or_else(|| self.picture_time(c"video-pts"))
                .or_else(|| self.picture_time(c"time-pos"))
        } else {
            None
        }
    }

    fn change_subtitle(&self, apply: impl FnOnce() -> Result<(), String>) -> Result<(), String> {
        let revision = self.track_revision.get();
        let anchor = self.paused_anchor();
        let verify_after_restart = if anchor.is_some()
            && self.property(c"current-tracks/video/id").is_some()
            && self.property(c"seeking").as_deref() == Some("no")
        {
            self.picture_time(c"time-pos")
        } else {
            None
        };
        let result = apply();
        self.check_subtitle_owner(revision)?;
        if let Some(target) = anchor {
            // Keep the selection even if the source stops accepting seeks.
            let restored = self.command(&["seek", &target.to_string(), "absolute+exact"]);
            self.paused_picture
                .set(restored.ok().map(|()| PausedPicture {
                    target,
                    verify_after_restart,
                }));
        }
        result
    }

    fn verify_paused_picture(&self) {
        let Some(mut picture) = self.paused_picture.get() else {
            return;
        };
        let Some(before) = picture.verify_after_restart.take() else {
            return;
        };
        if self.property(c"seeking").as_deref() == Some("yes") {
            return; // A newer seek has not restarted yet.
        }
        self.paused_picture.set(Some(picture));
        // A subtitle refresh and an exact seek can overlap. Both gpu-next
        // and direct output may then settle on a later frame. Compare with
        // the prior decoded clock since the requested time may lie between
        // frames. The check is consumed before issuing a corrective seek.
        if self.property(c"pause").as_deref() == Some("yes")
            && self.property(c"eof-reached").as_deref() != Some("yes")
            && self.property(c"current-tracks/video/id").is_some()
            && self.seekable() == Some(true)
            && self
                .picture_time(c"time-pos")
                .is_some_and(|now| (now - before).abs() > 0.001)
        {
            let _ = self.command(&["seek", &picture.target.to_string(), "absolute+exact"]);
        }
    }

    pub fn set_track_delay(
        &self,
        revision: u64,
        kind: TrackKind,
        milliseconds: f64,
    ) -> Result<(), String> {
        self.drain_events();
        if revision == 0 || self.track_revision.get() != revision {
            return Err("The selected media has changed".into());
        }
        // Depth conversion queues one frame. Preserve its presentation offset
        // when adjusting either subtitle or the audio clock while playing.
        let seconds = track_delay_seconds(milliseconds)? + self.presentation_delay.get();
        let property = match kind {
            TrackKind::Audio => return self.command(&["set", "audio-delay", &seconds.to_string()]),
            TrackKind::Subtitle => c"sub-delay",
            TrackKind::Secondary => c"secondary-sub-delay",
        };
        self.write_subtitle_settings(revision, &[(property, seconds.to_string())])
    }

    pub fn statistics(&self) -> PlaybackStatistics {
        #[cfg(target_os = "android")]
        let delay_us = |name| {
            let seconds = self.property(name)?.parse::<f64>().ok()?;
            seconds.is_finite().then(|| (seconds * 1e6).round() as i64)
        };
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
            audio_output: self.property(c"current-ao"),
            audio_codec: self.property(c"current-tracks/audio/codec"),
            audio_format: self.property(c"audio-out-params/format"),
            #[cfg(target_os = "android")]
            audio_delay_us: delay_us(c"audio-delay"),
            #[cfg(target_os = "android")]
            subtitle_delay_us: delay_us(c"sub-delay"),
            context: self.property(c"current-gpu-context"),
            hardware_decoder: self.hardware_decoder(),
            media_type: self.property(c"file-format"),
            video_codec: self.property(c"current-tracks/video/codec"),
            #[cfg(target_os = "android")]
            dolby_vision_profile: self
                .property(c"current-tracks/video/dolby-vision-profile")
                .and_then(|v| v.parse().ok()),
            #[cfg(target_os = "android")]
            dolby_vision_level: self
                .property(c"current-tracks/video/dolby-vision-level")
                .and_then(|v| v.parse().ok()),
            stereo_mode: self.property(c"video-params/stereo-in"),
            #[cfg(any(target_os = "linux", target_os = "android"))]
            hevc_views: self.property(c"current-tracks/video/demux-hevc-views"),
            #[cfg(target_os = "android")]
            mvc_views: self.property(c"current-tracks/video/demux-mvc-views"),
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
            #[cfg(target_os = "android")]
            rotation: self
                .property(c"video-params/rotate")
                .and_then(|v| v.parse().ok()),
            color_matrix: self.property(c"video-params/colormatrix"),
            color_levels: self.property(c"video-params/colorlevels"),
            color_primaries: self.property(c"video-params/primaries"),
            width: self.property(c"width").and_then(|v| v.parse().ok()),
            height: self.property(c"height").and_then(|v| v.parse().ok()),
            display_aspect: self
                .property(c"video-params/aspect")
                .and_then(|value| value.parse::<f64>().ok())
                .filter(|aspect| aspect.is_finite() && *aspect > 0.0),
            #[cfg(target_os = "android")]
            pixel_aspect: self
                .property(c"video-params/par")
                .and_then(|v| v.parse::<f64>().ok())
                .filter(|ratio| ratio.is_finite() && *ratio > 0.0),
            source_fps: self
                .property(c"container-fps")
                .and_then(|v| v.parse::<f64>().ok())
                .filter(|rate| rate.is_finite() && *rate > 0.0),
            #[cfg(target_os = "android")]
            video_pts: self.picture_time(c"video-pts"),
            dropped: self
                .property(c"frame-drop-count")
                .and_then(|v| v.parse().ok()),
            seekable: self.seekable(),
        }
    }

    fn set_track_revision(&self, next: u64) {
        let previous = self.track_revision.replace(next);
        if previous != next {
            self.reset_previews();
            *self.subtitle_fonts.borrow_mut() = Default::default();
            self.paused_audio_seek.set(None);
            self.paused_picture.set(None);
            *self.filters.borrow_mut() = Default::default();
            self.shaders_active.set(false); // mpv restores file-local options between entries.
            self.shader_frame_ready.set(false);
        }
    }

    fn drain_events(&self) {
        let mut error_slot = self.pending_error.borrow_mut();
        loop {
            let event = unsafe { &*mpv::mpv_wait_event(self.core.as_ptr(), 0.0) };
            if event.event_id == mpv::mpv_event_id_MPV_EVENT_NONE {
                // libmpv can deliver queued lifecycle events before the log
                // messages emitted during the same open. Resolve the cause
                // after draining both, even if END_FILE came first.
                if error_slot.as_deref() == Some("media-open")
                    && let Some(status) = self.opening_http_status.take()
                {
                    *error_slot = Some(format!("media-http-{status}"));
                }
                return;
            }
            #[cfg(any(windows, target_os = "linux", target_os = "macos"))]
            self.read_shader_adapter(event);
            if event.event_id == mpv::mpv_event_id_MPV_EVENT_COMMAND_REPLY {
                self.read_preview(event);
                continue;
            }
            if event.event_id == mpv::mpv_event_id_MPV_EVENT_LOG_MESSAGE
                && self.track_revision.get() == 0
            {
                let log = unsafe { &*event.data.cast::<mpv::mpv_event_log_message>() };
                let prefix = unsafe { CStr::from_ptr(log.prefix) }.to_bytes();
                if prefix.starts_with(b"ffmpeg")
                    && let Ok(text) = unsafe { CStr::from_ptr(log.text) }.to_str()
                    && let Some(code) = opening_http_status(text)
                {
                    self.opening_http_status.set(Some(code));
                }
            }
            if event.event_id == mpv::mpv_event_id_MPV_EVENT_START_FILE {
                *error_slot = None;
                self.opening_http_status.set(None);
                self.set_track_revision(0);
                let start = unsafe { &*event.data.cast::<mpv::mpv_event_start_file>() };
                self.playlist_entry.set(start.playlist_entry_id);
                self.music_from.set(
                    self.queued_music
                        .take()
                        .filter(|(id, _)| *id == start.playlist_entry_id)
                        .map(|(_, revision)| revision),
                );
            }
            if event.event_id == mpv::mpv_event_id_MPV_EVENT_FILE_LOADED {
                self.opening_http_status.set(None);
                self.set_track_revision(NEXT_TRACK_REVISION.fetch_add(1, Ordering::Relaxed));
                if let Some((id, target)) = self.paused_open.get()
                    && id == self.playlist_entry.get()
                {
                    self.paused_open.set(None);
                    if self.property(c"pause").as_deref() == Some("yes")
                        && self.property(c"current-tracks/video/id").is_none()
                        && self.property(c"current-tracks/audio/id").is_some()
                    {
                        self.paused_audio_seek.set(Some(target));
                    }
                }
            }
            if event.event_id == mpv::mpv_event_id_MPV_EVENT_PLAYBACK_RESTART {
                // FILE_LOADED can precede the new VO frame and its color parameters.
                self.shader_frame_ready.set(self.track_revision.get() != 0);
                self.verify_paused_picture();
            }
            if event.event_id == mpv::mpv_event_id_MPV_EVENT_END_FILE {
                self.set_track_revision(0);
                let end = unsafe { &*event.data.cast::<mpv::mpv_event_end_file>() };
                if end.reason == mpv::mpv_end_file_reason_MPV_END_FILE_REASON_ERROR {
                    *error_slot = Some(match end.error {
                        mpv::mpv_error_MPV_ERROR_LOADING_FAILED => "media-open".to_owned(),
                        mpv::mpv_error_MPV_ERROR_UNKNOWN_FORMAT
                        | mpv::mpv_error_MPV_ERROR_UNSUPPORTED
                        | mpv::mpv_error_MPV_ERROR_NOTHING_TO_PLAY => "media-format".to_owned(),
                        mpv::mpv_error_MPV_ERROR_AO_INIT_FAILED => "media-audio-output".to_owned(),
                        mpv::mpv_error_MPV_ERROR_VO_INIT_FAILED => "media-video-output".to_owned(),
                        _ => "media-decoder".to_owned(),
                    });
                }
            }
        }
    }

    /// mpv accepts loadfile before it has opened the stream. Read the resulting decoder error.
    pub fn take_error(&mut self) -> Option<String> {
        self.drain_events();
        self.pending_error.borrow_mut().take()
    }

    fn seekable(&self) -> Option<bool> {
        self.property(c"seekable").map(|value| value == "yes")
    }

    pub fn status(&self) -> PlaybackStatus {
        self.drain_events();
        let video_shader_available = self.video_shader_available();
        if !video_shader_available {
            let _ = self.clear_video_shaders();
        }
        let paused = self.property(c"pause").as_deref() == Some("yes");
        let ended = self.property(c"eof-reached").as_deref() == Some("yes");
        if !paused || ended {
            self.paused_audio_seek.set(None);
            self.paused_picture.set(None);
        }
        let position = self
            .property(c"time-pos")
            .and_then(|v| v.parse::<f64>().ok());
        // A sample boundary just before the requested lyric must not select the
        // previous line. Keep reporting the decoder clock until the seek lands.
        let position = position.map(|actual| {
            self.paused_audio_seek
                .get()
                .filter(|target| (actual - target).abs() <= 0.001)
                .unwrap_or(actual)
        });
        let seeking = self.property(c"seeking").as_deref() == Some("yes");
        PlaybackStatus {
            #[cfg(any(
                target_os = "android",
                target_os = "macos",
                target_os = "ios",
                target_os = "tvos"
            ))]
            display_aspect: self
                .property(c"video-params/aspect")
                .and_then(|value| value.parse::<f64>().ok())
                .filter(|aspect| aspect.is_finite() && *aspect > 0.0)
                .map(|aspect| {
                    match self
                        .property(c"video-params/rotate")
                        .and_then(|value| value.parse::<i32>().ok())
                    {
                        Some(angle) if angle.rem_euclid(180) == 90 => 1.0 / aspect,
                        _ => aspect,
                    }
                }),
            levels: self.playback_levels(),
            playback_filters: self.refresh_playback_filters(),
            video_shader_available,
            track_revision: self.track_revision.get(),
            subtitle_collision: self.property(c"sub-layout-collision").as_deref() == Some("yes"),
            subtitle_rows: if ended { 0 } else { self.subtitle_rows() },
            music_from: self.music_from.get(),
            video_mask_providers: self.foreground_mask_providers(),
            #[cfg(target_os = "macos")]
            seeking,
            buffering: self.property(c"paused-for-cache").as_deref() == Some("yes") || seeking,
            video_output: self.property(c"current-vo"),
            position,
            duration: self.property(c"duration").and_then(|v| v.parse().ok()),
            seekable: self.seekable().unwrap_or(false),
            width: self.property(c"width").and_then(|v| v.parse().ok()),
            height: self.property(c"height").and_then(|v| v.parse().ok()),
            paused,
            idle: self.property(c"idle-active").as_deref() == Some("yes"),
            ended,
        }
    }
}

// Read the transport diagnostic only while opening. Never retain or forward
// the text, which can include a signed media URL or server-provided reason.
fn opening_http_status(message: &str) -> Option<u16> {
    let line = message.trim_start();
    let transport = line
        .strip_prefix("http: ")
        .or_else(|| line.strip_prefix("https: "))
        .unwrap_or(line);
    let status = transport
        .strip_prefix("HTTP error ")?
        .split_ascii_whitespace()
        .next()?;
    if status.len() != 3 {
        return None;
    }
    status.parse().ok().filter(|n| (400..=599).contains(n))
}

impl<S> Drop for NativePlayer<S> {
    fn drop(&mut self) {
        self.set_track_revision(0);
        // Join the core and its VO threads before the caller can release the native window.
        unsafe { mpv::mpv_terminate_destroy(self.core.as_ptr()) };
    }
}
