use super::{NativePlayer, check, mpv};
use serde::{Deserialize, Serialize};

#[cfg(all(test, any(windows, target_os = "linux", target_os = "macos")))]
#[path = "../tests/filters/audio.rs"]
mod audio_tests;

#[cfg(all(test, windows))]
#[path = "../tests/filters/precision.rs"]
mod precision_tests;

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "lowercase")]
pub enum FilterKind {
    Resample,
    Crop,
    Compressor,
    Equalizer,
}

#[derive(Deserialize)]
#[serde(tag = "type", rename_all = "lowercase", deny_unknown_fields)]
enum Request {
    Set {
        operation: Operation,
    },
    Clear {
        kind: FilterKind,
    },
    Sample,
    Mixing,
    Insets {
        width: u32,
        height: u32,
        left: u32,
        right: u32,
        top: u32,
        bottom: u32,
        pts: f64,
        epoch: u64,
    },
}

#[derive(Deserialize)]
#[serde(
    tag = "kind",
    rename_all = "lowercase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
enum Operation {
    Resample {
        kernel: Kernel,
    },
    Crop {
        interval_ms: u32,
        confirmations: u32,
    },
    Compressor {
        threshold_db: f64,
        ratio: f64,
        attack_ms: f64,
        release_ms: f64,
    },
    Equalizer {
        frequency_hz: f64,
        q: f64,
        gain_db: f64,
    },
}

#[derive(Deserialize)]
#[serde(rename_all = "lowercase")]
enum Kernel {
    Oversample,
    Mitchell,
}

#[derive(Deserialize, Serialize)]
struct EdgeProfile {
    width: u32,
    height: u32,
    pts: f64,
    #[serde(default)]
    epoch: u64,
    rows: Vec<u8>,
    columns: Vec<u8>,
}

#[derive(Default, Clone)]
struct AudioGraph {
    compressor: Option<String>,
    equalizer: Option<String>,
}

#[derive(Default)]
pub(super) struct Filters {
    timing: Option<[String; 3]>,
    original_crop: Option<String>,
    crop_applied: bool,
    last_sample: Option<(u32, u32, f64)>,
    epoch: u64,
    audio: AudioGraph,
    audio_label: String,
    first_sample: Option<EdgeProfile>,
}

impl Filters {
    fn invalidate_crop_samples(&mut self) {
        self.epoch = self.epoch.wrapping_add(1);
        self.first_sample = None;
        self.last_sample = None;
    }
}

impl<S> NativePlayer<S> {
    // vo changes before current-vo while mpv is rebuilding the output.
    pub(super) fn gpu_video(&self) -> bool {
        self.shader_frame_ready.get()
            && self.property(c"current-vo").as_deref() == Some("gpu-next")
            && !matches!(
                self.property(c"vo").as_deref(),
                Some("avsamplebuffer" | "mediacodec_embed")
            )
    }

    pub(super) fn passthrough_selected(&self) -> bool {
        let Some(preference) = self.property(c"audio-spdif").filter(|p| !p.is_empty()) else {
            return false;
        };
        let Some(codec) = self.property(c"current-tracks/audio/codec") else {
            return self.property(c"current-tracks/audio/id").is_some();
        };
        preference
            .split(',')
            .any(|name| name == codec || name == "dts-hd" && codec == "dts")
    }

    fn playback_filter_kinds(&self) -> Vec<FilterKind> {
        if self.track_revision.get() == 0
            || self.property(c"foreground-mask-protected").as_deref() != Some("no")
        {
            return vec![];
        }
        let installed = self.filter_build.get_or_init(|| {
            self.property(c"lavfi-audio-filter-list")
                .and_then(|s| serde_json::from_str::<Vec<String>>(&s).ok())
        });
        let Some(installed) = installed else {
            return vec![];
        };
        let output = self.property(c"current-vo");
        if output.as_deref() == Some("avsamplebuffer")
            || self.property(c"vo").as_deref() == Some("avsamplebuffer")
        {
            return vec![];
        }
        let mut kinds = Vec::new();
        let audio_format = self.property(c"audio-out-params/format");
        let pcm = matches!(
            audio_format.as_deref(),
            Some(
                "u8" | "s16"
                    | "s32"
                    | "s64"
                    | "float"
                    | "double"
                    | "u8p"
                    | "s16p"
                    | "s32p"
                    | "s64p"
                    | "floatp"
                    | "doublep"
            )
        );
        let passthrough = self.passthrough_selected();
        if pcm && !passthrough {
            if installed.iter().any(|name| name == "acompressor") {
                kinds.push(FilterKind::Compressor);
            }
            if installed.iter().any(|name| name == "equalizer") {
                kinds.push(FilterKind::Equalizer);
            }
        }
        if self.gpu_video() {
            if self.property(c"video-params/rotate").as_deref() == Some("0") {
                kinds.push(FilterKind::Crop);
            }
            let hz = self
                .filter_number(c"display-fps")
                .or_else(|| self.filter_number(c"estimated-display-fps"));
            let fps = self
                .filter_number(c"container-fps")
                .or_else(|| self.filter_number(c"estimated-vf-fps"));
            let speed = self.filter_number(c"speed").unwrap_or(1.0);
            if hz
                .zip(fps)
                .is_some_and(|(hz, fps)| fps > 0.0 && hz > fps * speed * 1.01)
                && !passthrough
                && (pcm || audio_format.is_none())
            {
                kinds.push(FilterKind::Resample);
            }
        }
        kinds
    }

    pub(super) fn refresh_playback_filters(&self) -> Vec<FilterKind> {
        let kinds = self.playback_filter_kinds();
        for kind in [
            FilterKind::Resample,
            FilterKind::Crop,
            FilterKind::Compressor,
            FilterKind::Equalizer,
        ] {
            if !kinds.contains(&kind) {
                let _ = self.clear_filter(kind);
            }
        }
        kinds
    }

    fn filter_number(&self, name: &std::ffi::CStr) -> Option<f64> {
        self.property(name)?
            .parse::<f64>()
            .ok()
            .filter(|v| v.is_finite())
    }

    fn sample_source_edges(&self) -> Result<EdgeProfile, String> {
        let raw = self
            .property(c"video-edge-profile")
            .ok_or("Cannot sample source edges")?;
        serde_json::from_str(&raw).map_err(|e| e.to_string())
    }

    fn set_filter_option(&self, name: &str, value: &str) -> Result<(), String> {
        self.command(&["set", &format!("file-local-options/{name}"), value])
    }

    fn apply_timing(&self, values: &[String; 3]) -> Result<(), String> {
        let [kernel, sync, interpolation] = values;
        // Stop mixing before changing its kernel or clock on the way back to direct presentation.
        if interpolation == "no" {
            self.set_filter_option("interpolation", interpolation)?;
        }
        self.set_filter_option("tscale", kernel)?;
        self.set_filter_option("video-sync", sync)?;
        if interpolation != "no" {
            self.set_filter_option("interpolation", interpolation)?;
        }
        Ok(())
    }

    pub(super) fn localize_audio_filters(&self) -> Result<(), String> {
        // Mark the current structured chain file-local without stringifying its options or paths.
        let mut node: mpv::mpv_node = unsafe { std::mem::zeroed() };
        unsafe {
            let ptr = (&mut node as *mut mpv::mpv_node).cast();
            check(mpv::mpv_get_property(
                self.core.as_ptr(),
                c"af".as_ptr(),
                mpv::mpv_format_MPV_FORMAT_NODE,
                ptr,
            ))?;
            let code = mpv::mpv_set_property(
                self.core.as_ptr(),
                c"file-local-options/af".as_ptr(),
                mpv::mpv_format_MPV_FORMAT_NODE,
                ptr,
            );
            mpv::mpv_free_node_contents(&mut node);
            check(code)?;
        }
        Ok(())
    }

    fn update_graph(&self, next: AudioGraph, state: &mut Filters) -> Result<(), String> {
        let had_graph = state.audio.compressor.is_some() || state.audio.equalizer.is_some();
        let filters: Vec<_> = [&next.equalizer, &next.compressor]
            .into_iter()
            .flatten()
            .map(String::as_str)
            .collect();
        if filters.is_empty() {
            if had_graph {
                self.command(&["af", "remove", &state.audio_label])?;
            }
        } else {
            if !had_graph {
                // Preserve an existing filter even if its owner used the same label.
                let current = self.property(c"af").ok_or("Missing audio filter chain")?;
                let mut label = String::from("@mm-playback-audio");
                while current.contains(label.trim_start_matches('@')) {
                    label.push('_');
                }
                state.audio_label = label;
                self.localize_audio_filters()?;
            }
            // mpv replaces our label in place and rolls back an unsuccessful filter-chain reinit.
            self.command(&[
                "af",
                "add",
                &format!("{}:lavfi=[{}]", state.audio_label, filters.join(",")),
            ])?;
        }
        state.audio = next;
        Ok(())
    }

    fn clear_filter(&self, kind: FilterKind) -> Result<(), String> {
        let mut state = self.filters.borrow_mut();
        match kind {
            FilterKind::Resample => {
                if let Some(original) = &state.timing {
                    self.apply_timing(original)?;
                }
                state.timing = None;
            }
            FilterKind::Crop => {
                if state.crop_applied {
                    self.set_filter_option(
                        "video-crop",
                        state.original_crop.as_deref().unwrap_or(""),
                    )?;
                }
                if state.original_crop.is_some() {
                    self.command(&["del", "video-edge-profile"])?;
                    // A detector may be replaced on the same paused frame.
                    // Its old result must not apply to a new activation.
                    state.invalidate_crop_samples();
                }
                state.original_crop = None;
                state.crop_applied = false;
            }
            FilterKind::Compressor | FilterKind::Equalizer => {
                let mut next = state.audio.clone();
                let removed = if kind == FilterKind::Compressor {
                    next.compressor.take()
                } else {
                    next.equalizer.take()
                };
                if removed.is_some() {
                    self.update_graph(next, &mut state)?;
                }
            }
        }
        Ok(())
    }

    #[cfg(any(
        target_os = "android",
        target_os = "macos",
        target_os = "ios",
        target_os = "tvos"
    ))]
    pub(super) fn bypass_filters(&self, video_only: bool) -> Result<(), String> {
        self.drain_events();
        self.clear_filter(FilterKind::Resample)?;
        self.clear_filter(FilterKind::Crop)?;
        if !video_only {
            self.clear_filter(FilterKind::Equalizer)?;
            self.clear_filter(FilterKind::Compressor)?;
        }
        Ok(())
    }

    pub(super) fn reset_filter_crop(&self) -> Result<(), String> {
        let mut state = self.filters.borrow_mut();
        state.invalidate_crop_samples();
        if state.crop_applied {
            self.set_filter_option("video-crop", state.original_crop.as_deref().unwrap_or(""))?;
            state.crop_applied = false;
        }
        Ok(())
    }

    pub fn playback_filter(&self, revision: u64, request: &str) -> Result<String, String> {
        self.drain_events();
        if revision == 0 || self.track_revision.get() != revision {
            return Err("The selected media has changed".into());
        }
        if request.len() > 2048 {
            return Err("Invalid playback filter request".into());
        }
        let request: Request = serde_json::from_str(request).map_err(|e| e.to_string())?;
        let kinds = self.playback_filter_kinds();
        let require = |kind| {
            if kinds.contains(&kind) {
                Ok(())
            } else {
                Err("Playback filter unavailable on this output")
            }
        };
        match request {
            Request::Clear { kind } => self.clear_filter(kind)?,
            Request::Mixing => {
                return Ok((self.filters.borrow().timing.is_some()
                    && self.gpu_video()
                    && self.property(c"pause").as_deref() == Some("no")
                    && self.property(c"display-sync-active").as_deref() == Some("yes")
                    && self.property(c"video-frame-mixing").as_deref() == Some("yes"))
                .to_string());
            }
            Request::Set { operation } => {
                let mut state = self.filters.borrow_mut();
                match operation {
                    Operation::Resample { kernel } => {
                        require(FilterKind::Resample)?;
                        let current = [
                            self.property(c"tscale"),
                            self.property(c"video-sync"),
                            self.property(c"interpolation"),
                        ];
                        let [Some(scale), Some(sync), Some(interpolation)] = current else {
                            return Err("Missing display timing options".into());
                        };
                        let current = [scale, sync, interpolation];
                        let scale = match kernel {
                            Kernel::Oversample => "oversample",
                            Kernel::Mitchell => "mitchell",
                        };
                        if let Err(error) = self.apply_timing(&[
                            scale.into(),
                            "display-resample".into(),
                            "yes".into(),
                        ]) {
                            self.apply_timing(&current)?;
                            return Err(error);
                        }
                        state.timing.get_or_insert(current);
                    }
                    Operation::Crop {
                        interval_ms,
                        confirmations,
                    } => {
                        require(FilterKind::Crop)?;
                        if !(250..=5000).contains(&interval_ms)
                            || !(2..=10).contains(&confirmations)
                        {
                            return Err("Invalid crop sampling policy".into());
                        }
                        if state.original_crop.is_none() {
                            let original = self
                                .property(c"video-crop")
                                .ok_or("Missing source rectangle")?;
                            state.first_sample = Some(self.sample_source_edges()?);
                            state.original_crop = Some(original);
                        }
                    }
                    Operation::Compressor {
                        threshold_db,
                        ratio,
                        attack_ms,
                        release_ms,
                    } => {
                        require(FilterKind::Compressor)?;
                        if !(-50.0..=0.0).contains(&threshold_db)
                            || !(1.0..=20.0).contains(&ratio)
                            || !(0.1..=200.0).contains(&attack_ms)
                            || !(5.0..=1000.0).contains(&release_ms)
                        {
                            return Err("Invalid compressor parameters".into());
                        }
                        let threshold = 10_f64.powf(threshold_db / 20.0);
                        let mut graph = state.audio.clone();
                        graph.compressor = Some(format!(
                            "acompressor=threshold={threshold}:ratio={ratio}:attack={attack_ms}:release={release_ms}:knee=1"
                        ));
                        self.update_graph(graph, &mut state)?;
                    }
                    Operation::Equalizer {
                        frequency_hz,
                        q,
                        gain_db,
                    } => {
                        require(FilterKind::Equalizer)?;
                        let nyquist = self
                            .filter_number(c"audio-params/samplerate")
                            .unwrap_or(0.0)
                            / 2.0;
                        if !(100.0..=8000.0).contains(&frequency_hz)
                            || frequency_hz >= nyquist
                            || !(0.1..=10.0).contains(&q)
                            || !(-12.0..=12.0).contains(&gain_db)
                        {
                            return Err("Invalid equalizer parameters".into());
                        }
                        let mut graph = state.audio.clone();
                        graph.equalizer = Some(format!(
                            "equalizer=f={frequency_hz}:width_type=q:w={q}:g={gain_db}"
                        ));
                        self.update_graph(graph, &mut state)?;
                    }
                }
            }
            Request::Sample => {
                require(FilterKind::Crop)?;
                let mut state = self.filters.borrow_mut();
                if state.original_crop.is_none() {
                    return Err("Crop detector is off".into());
                }
                if self.property(c"seeking").as_deref() == Some("yes") {
                    return Ok("null".into());
                }
                let mut profile = match state.first_sample.take() {
                    Some(first) => first,
                    None => self.sample_source_edges()?,
                };
                state.last_sample = Some((profile.width, profile.height, profile.pts));
                profile.epoch = state.epoch;
                return serde_json::to_string(&profile).map_err(|e| e.to_string());
            }
            Request::Insets {
                width,
                height,
                pts,
                epoch,
                left,
                right,
                top,
                bottom,
            } => {
                require(FilterKind::Crop)?;
                let mut state = self.filters.borrow_mut();
                let original = state
                    .original_crop
                    .as_deref()
                    .ok_or("Crop detector is off")?;
                if left >= width || right >= width - left || top >= height || bottom >= height - top
                {
                    return Err("Invalid crop rectangle".into());
                }
                if self.filter_number(c"video-params/w") != Some(width.into())
                    || self.filter_number(c"video-params/h") != Some(height.into())
                    || state.epoch != epoch
                    || !state.last_sample.is_some_and(|(w, h, t)| {
                        w == width && h == height && (t - pts).abs() < 1e-6
                    })
                {
                    return Ok("false".into());
                }
                if left == 0 && right == 0 && top == 0 && bottom == 0 {
                    self.set_filter_option("video-crop", original)?;
                    state.crop_applied = false;
                } else {
                    self.set_filter_option(
                        "video-crop",
                        &format!(
                            "{}x{}+{left}+{top}",
                            width - left - right,
                            height - top - bottom
                        ),
                    )?;
                    state.crop_applied = true;
                }
                state.last_sample = None;
            }
        }
        Ok("null".into())
    }
}
