use super::{NativePlayer, TrackKind};
use serde::{Deserialize, Serialize};

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SubtitleLayout {
    pub mode: String,
    pub primary_margin: i32,
    pub secondary_margin: i32,
    pub lock: String,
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
    fn check_subtitle_owner(&self, revision: u64) -> Result<(), String> {
        self.drain_events();
        if revision == 0 || self.track_revision.get() != revision {
            return Err("The selected media has changed".into());
        }
        Ok(())
    }

    fn subtitle_pair(&self) -> [u32; 2] {
        [c"current-tracks/sub/id", c"current-tracks/sub2/id"].map(|key| {
            self.property(key)
                .and_then(|value| value.parse().ok())
                .unwrap_or_default()
        })
    }

    fn write_subtitle_slot(&self, slot: usize, id: u32) -> Result<(), String> {
        let value = if id == 0 {
            "no".to_owned()
        } else {
            id.to_string()
        };
        self.command(&["set", ["sid", "secondary-sid"][slot], &value])
    }

    pub(super) fn select_subtitle(
        &self,
        revision: u64,
        secondary: bool,
        id: u32,
    ) -> Result<(), String> {
        let slot = usize::from(secondary);
        let current = self.subtitle_pair();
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
            self.check_subtitle_owner(revision)?;
            let result = self.write_subtitle_slot(slot, id);
            self.check_subtitle_owner(revision)?;
            if result.is_ok() && self.subtitle_pair() == target {
                return Ok(());
            }
            self.write_subtitle_slot(slot, current[slot])?;
            Err("The requested subtitle could not be selected".into())
        })
    }

    pub fn swap_subtitles(&self, revision: u64) -> Result<(), String> {
        self.check_subtitle_owner(revision)?;
        let current = self.subtitle_pair();
        let [Some(primary), Some(secondary)] =
            [c"sub-delay", c"secondary-sub-delay"].map(|key| self.property(key))
        else {
            return Err("Subtitle delays unavailable".into());
        };
        // mpv cannot have the same track selected twice. Vacate the first
        // slot before transferring its track. Anchor a paused picture once.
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
        let assign =
            |tracks: [u32; 2], delays: [&str; 2], display: SubtitleLayout| -> Result<(), String> {
                self.check_subtitle_owner(revision)?;
                self.write_subtitle_slot(0, 0)?;
                self.write_subtitle_slot(1, tracks[1])?;
                self.write_subtitle_slot(0, tracks[0])?;
                self.command(&["set", "sub-delay", delays[0]])?;
                self.command(&["set", "secondary-sub-delay", delays[1]])?;
                self.set_subtitle_layout(revision, display)?;
                self.check_subtitle_owner(revision)?;
                if self.subtitle_pair() != tracks {
                    return Err("Subtitle swap was not applied".into());
                }
                Ok(())
            };
        self.change_subtitle(|| {
            if let Err(error) = assign([current[1], current[0]], [&secondary, &primary], swapped) {
                assign(current, [&primary, &secondary], layout)?;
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
        let old = self.subtitle_layout();
        if old == layout {
            return Ok(());
        }
        let set = |value: &SubtitleLayout| -> Result<(), String> {
            self.check_subtitle_owner(revision)?;
            let flag = |name: &str| if value.lock == name { "yes" } else { "no" };
            for (name, setting) in [
                (
                    "sub-layout-primary-margin",
                    value.primary_margin.to_string(),
                ),
                (
                    "sub-layout-secondary-margin",
                    value.secondary_margin.to_string(),
                ),
                ("sub-layout-primary-lock", flag("primary").into()),
                ("sub-layout-secondary-lock", flag("secondary").into()),
                ("sub-layout", value.mode.clone()),
            ] {
                self.command(&["set", &format!("file-local-options/{name}"), &setting])?;
            }
            self.check_subtitle_owner(revision)?;
            if self.subtitle_layout() != *value {
                return Err("Subtitle layout unavailable".into());
            }
            Ok(())
        };
        if let Err(error) = set(&layout) {
            let _ = set(&old);
            return Err(error);
        }
        Ok(())
    }

    /// The mobile bridges accept this narrow command set, never raw mpv properties.
    pub fn subtitle_control(&self, revision: u64, request: &str) -> Result<u32, String> {
        let command = serde_json::from_str(request).map_err(|_| "Invalid subtitle command")?;
        match command {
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
