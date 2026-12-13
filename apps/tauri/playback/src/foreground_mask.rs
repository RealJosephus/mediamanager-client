use super::NativePlayer;
use serde::Deserialize;
use std::fmt::Write;

#[derive(Deserialize)]
struct Model {
    plugin: String,
    asset: String,
    inventory: String,
    width: u32,
    height: u32,
    output_width: u32,
    output_height: u32,
    channels: u32,
    sha256: String,
}

type ReadAsset = Box<dyn Fn(&str, usize) -> Option<Vec<u8>> + Send + Sync>;

pub(super) struct MaskAssets {
    models: Vec<Model>,
    read: ReadAsset,
}

#[derive(Deserialize)]
#[serde(
    tag = "type",
    rename_all = "lowercase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
enum Update {
    Configure {
        plugin_id: String,
        model_asset: String,
        model_metadata_asset: String,
        input_width: u32,
        input_height: u32,
        foreground_channel: u32,
        desktop_hz: f32,
        mobile_hz: f32,
        confidence_threshold: f32,
        feather_radius_px: f32,
        temporal_alpha: f32,
    },
    Scene {
        width: u32,
        height: u32,
        font: u32,
        opacity: Option<u32>,
        cues: Vec<Cue>,
    },
    Clear,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Cue {
    start: f64,
    end: f64,
    from_x: i32,
    to_x: i32,
    y: i32,
    color: u32,
    text: String,
}

fn ass_time(seconds: f64) -> String {
    let ticks = (seconds * 100.0).round() as u64;
    format!(
        "{}:{:02}:{:02}.{:02}",
        ticks / 360000,
        ticks / 6000 % 60,
        ticks / 100 % 60,
        ticks % 100
    )
}

// Only the host constructs ASS. Input contains plain text and geometry, with no fonts, paths or override tags.
fn comment_script(
    width: u32,
    height: u32,
    font: u32,
    opacity: u32,
    cues: &[Cue],
) -> Result<String, String> {
    if !(1..=16384).contains(&width)
        || !(1..=16384).contains(&height)
        || !(1..=256).contains(&font)
        || !(1..=100).contains(&opacity)
        || cues.len() > 4096
    {
        return Err("Invalid comment layout".into());
    }
    let alpha = (255 * (100 - opacity) + 50) / 100;
    let mut script = format!(
        "[Script Info]\nScriptType: v4.00+\nPlayResX: {width}\nPlayResY: {height}\n\
         ScaledBorderAndShadow: yes\nWrapStyle: 2\n[V4+ Styles]\n\
         Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, \
         Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, \
         MarginL, MarginR, MarginV, Encoding\n\
         Style: Comment,sans-serif,{font},&H00FFFFFF,&H00FFFFFF,&H00141414,&H00000000,-1,0,0,0,100,100,0,0,1,1.5,0,7,0,0,0,1\n\
         [Events]\nFormat: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\n"
    );
    for cue in cues {
        if !(0.0..=359999.0).contains(&cue.start)
            || !(cue.start..=359999.0).contains(&cue.end)
            || cue.end <= cue.start
            || cue.text.len() > 8192
            || cue.color > 0xffffff
            || [cue.from_x, cue.to_x, cue.y]
                .iter()
                .any(|n| !(-32768..=32768).contains(n))
        {
            return Err("Invalid comment cue".into());
        }
        let bgr = (cue.color & 255) << 16 | (cue.color & 0xff00) | cue.color >> 16;
        write!(
            script,
            "Dialogue: 0,{},{},Comment,,0,0,0,,{{\\move({},{},{},{})\\1c&H{:06X}&\\alpha&H{alpha:02X}&}}",
            ass_time(cue.start),
            ass_time(cue.end),
            cue.from_x,
            cue.y,
            cue.to_x,
            cue.y,
            bgr
        )
        .unwrap();
        for ch in cue.text.chars() {
            match ch {
                '{' => script.push_str("\\{"),
                '\\' => script.push_str("\\\u{2060}"),
                c if c.is_control() => script.push(' '),
                c => script.push(c),
            }
        }
        script.push('\n');
    }
    Ok(script)
}

impl<S> NativePlayer<S> {
    /// Install the host's bundled resource reader before opening a movie. Only the small catalog
    /// is read here. Model programs come from the trusted TFLite packager and load on selection.
    pub fn set_mask_resources(
        &mut self,
        read: impl Fn(&str, usize) -> Option<Vec<u8>> + Send + Sync + 'static,
    ) {
        self.mask_assets = read("catalog.json", 256 * 1024)
            .and_then(|bytes| serde_json::from_slice::<Vec<Model>>(&bytes).ok())
            .filter(|models| {
                models.iter().all(|m| {
                    m.sha256.len() == 64 && m.sha256.bytes().all(|b| b.is_ascii_hexdigit())
                })
            })
            .map(|models| MaskAssets {
                models,
                read: Box::new(read),
            });
    }

    pub fn set_mask_directory(&mut self, directory: std::path::PathBuf) {
        use std::io::Read;
        self.set_mask_resources(move |name, max| {
            let file = std::fs::File::open(directory.join(name)).ok()?;
            if file.metadata().ok()?.len() > max as u64 {
                return None;
            }
            let mut data = Vec::new();
            file.take(max as u64 + 1).read_to_end(&mut data).ok()?;
            (data.len() <= max).then_some(data)
        });
    }

    pub(super) fn foreground_mask_providers(&self) -> Vec<String> {
        let Some(assets) = &self.mask_assets else {
            return Vec::new();
        };
        if assets.models.is_empty()
            || self.passthrough_selected()
            || self.track_revision.get() == 0
            || self.property(c"foreground-mask-available").as_deref() != Some("yes")
        {
            return Vec::new();
        }
        let mut providers: Vec<_> = assets.models.iter().map(|m| m.plugin.clone()).collect();
        providers.dedup();
        providers
    }

    pub fn update_foreground_mask(&self, revision: u64, update: &str) -> Result<(), String> {
        self.drain_events();
        if revision == 0 || self.track_revision.get() != revision || update.len() > 1024 * 1024 {
            return Err("Invalid foreground mask request".into());
        }
        let entry = self.playlist_entry.get().to_string();
        match serde_json::from_str(update).map_err(|e| e.to_string())? {
            Update::Clear => self.command(&["foreground-mask", &entry, "clear"]),
            _ if self.passthrough_selected() => {
                Err("Foreground masking unavailable during passthrough".into())
            }
            Update::Scene {
                width,
                height,
                font,
                opacity,
                cues,
            } => {
                let script = comment_script(width, height, font, opacity.unwrap_or(100), &cues)?;
                self.command(&["foreground-mask", &entry, "scene", &script])
            }
            Update::Configure {
                plugin_id,
                model_asset,
                model_metadata_asset,
                input_width,
                input_height,
                foreground_channel,
                desktop_hz,
                mobile_hz,
                confidence_threshold,
                feather_radius_px,
                temporal_alpha,
            } => {
                use sha2::{Digest, Sha256};
                let assets = self
                    .mask_assets
                    .as_ref()
                    .ok_or("Foreground models unavailable")?;
                let model = assets
                    .models
                    .iter()
                    .find(|m| {
                        m.plugin == plugin_id
                            && m.asset == model_asset
                            && m.inventory == model_metadata_asset
                            && m.width == input_width
                            && m.height == input_height
                            && foreground_channel < m.channels
                    })
                    .ok_or("Unsupported foreground model")?;
                let hz = if cfg!(any(
                    target_os = "android",
                    target_os = "ios",
                    target_os = "tvos"
                )) {
                    mobile_hz
                } else {
                    desktop_hz
                };
                if !(1.0..=30.0).contains(&hz)
                    || !(0.0..=1.0).contains(&temporal_alpha)
                    || !(0.0..=1.0).contains(&confidence_threshold)
                    || !(0.0..=8.0).contains(&feather_radius_px)
                {
                    return Err("Invalid foreground model settings".into());
                }
                let data = (assets.read)(&format!("{}.glsl", model.sha256), 16 * 1024 * 1024)
                    .ok_or("Foreground model resource unavailable")?;
                let mut digest = String::with_capacity(64);
                for byte in Sha256::digest(&data) {
                    write!(digest, "{byte:02x}").unwrap();
                }
                if digest != model.sha256 {
                    return Err("Foreground model integrity check failed".into());
                }
                let graph = std::str::from_utf8(&data).map_err(|e| e.to_string())?;
                self.command(&[
                    "foreground-mask",
                    &entry,
                    "configure",
                    graph,
                    &model.width.to_string(),
                    &model.height.to_string(),
                    &model.output_width.to_string(),
                    &model.output_height.to_string(),
                    &foreground_channel.to_string(),
                    &hz.to_string(),
                    &confidence_threshold.to_string(),
                    &feather_radius_px.to_string(),
                    &temporal_alpha.to_string(),
                ])
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::{Cue, comment_script};

    #[test]
    fn comment_opacity_applies_to_the_outline_and_fill_only() {
        let cues = [Cue {
            start: 0.0,
            end: 4.0,
            from_x: 1,
            to_x: 20,
            y: 0,
            color: 0xff0000,
            text: "First".into(),
        }];
        let script = comment_script(640, 480, 26, 50, &cues).unwrap();
        assert!(script.contains(r"\1c&H0000FF&\alpha&H80&"));
        assert!(comment_script(640, 480, 26, 101, &cues).is_err());
    }
}
