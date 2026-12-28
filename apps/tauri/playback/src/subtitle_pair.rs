use super::{NativePlayer, TrackKind};
use serde::{Deserialize, Serialize};
use std::ffi::CStr;

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SubtitleLayout {
    pub mode: String,
    pub primary_margin: i32,
    pub secondary_margin: i32,
    pub lock: String,
}

impl SubtitleLayout {
    fn settings(&self) -> [(&'static CStr, String); 5] {
        let flag = |name: &str| if self.lock == name { "yes" } else { "no" };
        [
            (
                c"sub-layout-primary-margin",
                self.primary_margin.to_string(),
            ),
            (
                c"sub-layout-secondary-margin",
                self.secondary_margin.to_string(),
            ),
            (c"sub-layout-primary-lock", flag("primary").into()),
            (c"sub-layout-secondary-lock", flag("secondary").into()),
            (c"sub-layout", self.mode.clone()),
        ]
    }
}

#[derive(Deserialize)]
#[serde(tag = "action", rename_all = "camelCase", deny_unknown_fields)]
enum SubtitleCommand {
    Select {
        id: u32,
    },
    Delay {
        milliseconds: f64,
    },
    Swap,
    FontChunk {
        index: u8,
        offset: usize,
        data: String,
        complete: bool,
    },
    ApplyFonts,
    DiscardFonts,
    Layout {
        layout: SubtitleLayout,
    },
    Load {
        source: String,
        title: String,
        language: String,
    },
}

impl<S> NativePlayer<S> {
    pub(super) fn check_subtitle_owner(&self, revision: u64) -> Result<(), String> {
        self.drain_events();
        if revision == 0 || self.track_revision.get() != revision {
            return Err("The selected media has changed".into());
        }
        Ok(())
    }

    pub(super) fn subtitle_pair(&self) -> Result<[u32; 2], String> {
        // current-tracks may fall back to another selected track while lavfi
        // owns an input. sid and secondary-sid read the actual slot directly.
        let read = |key| match self.property(key).as_deref() {
            Some("no" | "-2") => Some(0),
            Some(value) => value.parse::<u32>().ok(),
            None => None,
        };
        let pair = [
            read(c"sid").ok_or("Primary track unavailable")?,
            read(c"secondary-sid").ok_or("Secondary track unavailable")?,
        ];
        if pair[0] != 0 && pair[0] == pair[1] {
            return Err("Invalid subtitle selection".into());
        }
        Ok(pair)
    }

    fn write_subtitle_slot(&self, revision: u64, slot: usize, id: u32) -> Result<(), String> {
        self.check_subtitle_owner(revision)?;
        let value = if id == 0 {
            "no".to_owned()
        } else {
            id.to_string()
        };
        self.command(&["set", ["sid", "secondary-sid"][slot], &value])
    }

    fn assign_subtitles(&self, revision: u64, target: [u32; 2]) -> Result<(), String> {
        let current = self.subtitle_pair()?;
        // mpv cannot have the same track selected twice. Vacate the first
        // slot only when transferring it to the second slot.
        let release = current[0] != 0 && current[0] == target[1];
        if release {
            self.write_subtitle_slot(revision, 0, 0)?;
        }
        if current[1] != target[1] {
            self.write_subtitle_slot(revision, 1, target[1])?;
        }
        if current[0] != target[0] && (!release || target[0] != 0) {
            self.write_subtitle_slot(revision, 0, target[0])?;
        }
        self.check_subtitle_owner(revision)?;
        if self.subtitle_pair()? != target {
            return Err("The requested subtitle could not be selected".into());
        }
        Ok(())
    }

    fn setting_matches(&self, key: &CStr, value: &str) -> bool {
        let Some(actual) = self.property(key) else {
            return false;
        };
        actual == value
            || (key.to_bytes().ends_with(b"-delay")
                && actual
                    .parse::<f64>()
                    .ok()
                    .zip(value.parse::<f64>().ok())
                    .is_some_and(|(a, b)| (a - b).abs() <= 0.000_001))
    }

    // Read every old value before touching any property. On failure roll back
    // all modified fields, including those after a rejected write, and verify
    // the rollback. Never apply the previous movie's settings to a new owner.
    pub(super) fn write_subtitle_settings(
        &self,
        revision: u64,
        values: &[(&'static CStr, String)],
    ) -> Result<(), String> {
        self.check_subtitle_owner(revision)?;
        let mut edits = Vec::new();
        for &(key, ref target) in values {
            let old = self.property(key).ok_or("Subtitle setting unavailable")?;
            if old != *target {
                let name = key.to_str().map_err(|_| "Invalid subtitle setting")?;
                edits.push((key, format!("file-local-options/{name}"), old, target));
            }
        }
        let result = (|| {
            for (_, name, _, target) in &edits {
                self.check_subtitle_owner(revision)?;
                self.command(&["set", name, target])?;
            }
            self.check_subtitle_owner(revision)?;
            if !values
                .iter()
                .all(|(key, target)| self.setting_matches(key, target))
            {
                return Err("Subtitle settings were not applied".into());
            }
            Ok(())
        })();
        if result.is_err() {
            for (key, name, old, _) in edits.iter().rev() {
                self.check_subtitle_owner(revision)?;
                if !self.setting_matches(key, old) {
                    let _ = self.command(&["set", name, old]);
                }
            }
            self.check_subtitle_owner(revision)?;
            if !edits
                .iter()
                .all(|(key, _, old, _)| self.setting_matches(key, old))
            {
                return Err("Subtitle settings could not be restored".into());
            }
        }
        result
    }

    pub(super) fn select_subtitle(
        &self,
        revision: u64,
        secondary: bool,
        id: u32,
    ) -> Result<(), String> {
        let slot = usize::from(secondary);
        let current = self.subtitle_pair()?;
        if current[slot] == id {
            return Ok(());
        }
        if id != 0 && current[1 - slot] == id {
            return self.swap_subtitles(revision);
        }
        if id != 0
            && !self
                .track_entries()
                .iter()
                .any(|t| t.kind == TrackKind::Subtitle && t.id == id)
        {
            return Err("The requested subtitle is unavailable".into());
        }
        let mut target = current;
        target[slot] = id;
        self.change_subtitle(|| {
            if let Err(error) = self.assign_subtitles(revision, target) {
                self.assign_subtitles(revision, current)?;
                return Err(error);
            }
            Ok(())
        })
    }

    pub fn swap_subtitles(&self, revision: u64) -> Result<(), String> {
        self.check_subtitle_owner(revision)?;
        let current = self.subtitle_pair()?;
        let [Some(primary), Some(secondary)] =
            [c"sub-delay", c"secondary-sub-delay"].map(|key| self.property(key))
        else {
            return Err("Subtitle delays unavailable".into());
        };
        // Anchor a paused picture only once for both track transfers.
        let layout = self.subtitle_layout();
        let swapped = SubtitleLayout {
            mode: layout.mode.clone(),
            primary_margin: layout.secondary_margin,
            secondary_margin: layout.primary_margin,
            lock: match layout.lock.as_str() {
                "primary" => "secondary",
                "secondary" => "primary",
                _ => "none",
            }
            .into(),
        };
        let mut settings = Vec::from(swapped.settings());
        settings.extend([(c"sub-delay", secondary), (c"secondary-sub-delay", primary)]);
        self.change_subtitle(|| {
            if let Err(error) = self
                .assign_subtitles(revision, [current[1], current[0]])
                .and_then(|_| self.write_subtitle_settings(revision, &settings))
            {
                self.assign_subtitles(revision, current)?;
                return Err(error);
            }
            Ok(())
        })
    }

    pub(super) fn subtitle_layout(&self) -> SubtitleLayout {
        let margin = |key| {
            self.property(key)
                .and_then(|value| value.parse().ok())
                .unwrap_or_default()
        };
        SubtitleLayout {
            mode: self
                .property(c"sub-layout")
                .unwrap_or_else(|| "auto".into()),
            primary_margin: margin(c"sub-layout-primary-margin"),
            secondary_margin: margin(c"sub-layout-secondary-margin"),
            lock: if self.property(c"sub-layout-primary-lock").as_deref() == Some("yes") {
                "primary"
            } else if self.property(c"sub-layout-secondary-lock").as_deref() == Some("yes") {
                "secondary"
            } else {
                "none"
            }
            .into(),
        }
    }

    pub fn set_subtitle_layout(&self, revision: u64, layout: SubtitleLayout) -> Result<(), String> {
        self.check_subtitle_owner(revision)?;
        if !matches!(layout.mode.as_str(), "auto" | "original" | "split" | "bar")
            || !matches!(layout.lock.as_str(), "none" | "primary" | "secondary")
            || !(-90..=90).contains(&layout.primary_margin)
            || !(-90..=90).contains(&layout.secondary_margin)
        {
            return Err("Invalid subtitle layout".into());
        }
        self.write_subtitle_settings(revision, &layout.settings())
    }

    /// The mobile bridges accept this narrow command set, never raw mpv properties.
    pub fn subtitle_control(&self, revision: u64, request: &str) -> Result<u32, String> {
        self.subtitle_control_in(revision, request, &std::env::temp_dir())
    }

    pub fn subtitle_control_in(
        &self,
        revision: u64,
        request: &str,
        cache: &std::path::Path,
    ) -> Result<u32, String> {
        let command = serde_json::from_str(request).map_err(|_| "Invalid subtitle command")?;
        match command {
            SubtitleCommand::FontChunk {
                index,
                offset,
                data,
                complete,
            } => {
                self.check_subtitle_owner(revision)?;
                self.subtitle_fonts
                    .borrow_mut()
                    .push(cache, index, offset, &data, complete)?;
            }
            SubtitleCommand::ApplyFonts => self.apply_subtitle_fonts(revision)?,
            SubtitleCommand::DiscardFonts => {
                self.check_subtitle_owner(revision)?;
                self.subtitle_fonts.borrow_mut().discard();
            }
            SubtitleCommand::Select { id } => {
                self.select_track(revision, TrackKind::Secondary, id)?
            }
            SubtitleCommand::Delay { milliseconds } => {
                self.set_track_delay(revision, TrackKind::Secondary, milliseconds)?
            }
            SubtitleCommand::Swap => self.swap_subtitles(revision)?,
            SubtitleCommand::Layout { layout } => self.set_subtitle_layout(revision, layout)?,
            SubtitleCommand::Load {
                source,
                title,
                language,
            } => return self.load_subtitle_for(revision, &source, &title, &language, true),
        }
        Ok(0)
    }
}
