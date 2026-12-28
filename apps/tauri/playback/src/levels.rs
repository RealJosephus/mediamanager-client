use super::NativePlayer;

#[derive(Clone, Copy, Debug, Default, PartialEq, serde::Serialize)]
pub struct PlaybackLevels {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub rate: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub volume: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub muted: Option<bool>,
}

fn property(key: &str, value: f64) -> Result<(&'static str, String), String> {
    match key {
        "rate" if (0.5..=4.0).contains(&value) => Ok(("speed", value.to_string())),
        "volume" if (0.0..=100.0).contains(&value) => Ok(("volume", value.to_string())),
        "muted" if value == 0.0 => Ok(("mute", "no".into())),
        "muted" if value == 1.0 => Ok(("mute", "yes".into())),
        _ => Err("Invalid playback setting".into()),
    }
}

impl PlaybackLevels {
    pub(super) fn options(self) -> Result<String, String> {
        let (_, speed) = property("rate", self.rate.unwrap_or(1.0))?;
        let (_, volume) = property("volume", self.volume.unwrap_or(100.0))?;
        let muted = if self.muted == Some(true) {
            "yes"
        } else {
            "no"
        };
        Ok(format!("speed={speed},volume={volume},mute={muted}"))
    }

    fn value(self, key: &str) -> Option<f64> {
        match key {
            "rate" => self.rate,
            "volume" => self.volume,
            "muted" => self.muted.map(|muted| if muted { 1.0 } else { 0.0 }),
            _ => None,
        }
    }
}

impl<S> NativePlayer<S> {
    pub(super) fn playback_levels(&self) -> PlaybackLevels {
        if self.track_revision.get() == 0 || self.passthrough_selected() {
            return PlaybackLevels::default();
        }
        let rate = self.property(c"speed").and_then(|v| v.parse().ok());
        if self.property(c"current-tracks/audio/id").is_none() {
            return PlaybackLevels {
                rate,
                ..Default::default()
            };
        }
        let volume = self.property(c"volume").and_then(|v| v.parse().ok());
        let muted = match self.property(c"mute").as_deref() {
            Some("yes") => Some(true),
            Some("no") => Some(false),
            _ => None,
        };
        PlaybackLevels {
            rate,
            volume,
            muted,
        }
    }

    pub fn set_playback_level(&self, revision: u64, key: &str, value: f64) -> Result<(), String> {
        let (name, setting) = property(key, value)?;
        self.drain_events();
        if revision == 0 || self.track_revision.get() != revision {
            return Err("The selected media has changed".into());
        }
        let Some(previous) = self.playback_levels().value(key) else {
            return Err("Playback setting unavailable on this output".into());
        };
        // The audio clock subtracts speed * output delay from the written
        // timestamp. A paused queue still holds samples at the old speed.
        // Refill it at the same lyric instead of retiming those samples.
        let anchor = if key == "rate"
            && previous != value
            && self.property(c"current-tracks/video/id").is_none()
        {
            self.paused_anchor()
        } else {
            None
        };
        self.command(&["set", name, &setting])?;
        if let Some(position) = anchor {
            match self.seek_on_track(revision, position) {
                Ok(true) => {}
                Ok(false) => return Err("The selected media has changed".into()),
                Err(error) => {
                    self.drain_events();
                    if self.track_revision.get() == revision {
                        let _ = self.command(&["set", name, &previous.to_string()]);
                    }
                    return Err(error);
                }
            }
        }
        if !self
            .playback_levels()
            .value(key)
            .is_some_and(|actual| (actual - value).abs() < 0.0001)
        {
            return Err("Playback setting was not applied".into());
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_valid_decoder_levels_are_accepted() {
        for (key, value) in [
            ("volume", -1.0),
            ("volume", 100.1),
            ("rate", f64::NAN),
            ("rate", f64::INFINITY),
            ("rate", 0.49),
            ("rate", 4.01),
            ("muted", 0.5),
            ("ao-volume", 0.0),
        ] {
            assert!(property(key, value).is_err());
        }
        assert_eq!(property("rate", 4.0).unwrap(), ("speed", "4".into()));
        assert_eq!(
            PlaybackLevels::default().options().unwrap(),
            "speed=1,volume=100,mute=no"
        );
        let levels = PlaybackLevels {
            rate: Some(0.5),
            volume: Some(0.0),
            muted: Some(true),
        };
        assert_eq!(levels.options().unwrap(), "speed=0.5,volume=0,mute=yes");
    }
}
