use super::NativePlayer;
use serde_json::Value;
use url::Url;

fn audio_url(text: &str) -> Option<Url> {
    Url::parse(text).ok().filter(|url| {
        matches!(url.scheme(), "https" | "http")
            && url.has_host()
            && url.username().is_empty()
            && url.password().is_none()
            && url.fragment().is_none()
    })
}

/// Only a finite numeric gain crosses the host boundary. A positive gain
/// always passes through a linked-channel lookahead limiter, even if the
/// server reported a peak. Disable automatic makeup and compensate its delay.
fn normalization(gain_db: f64) -> Result<Option<String>, String> {
    if !(-24.0..=24.0).contains(&gain_db) {
        return Err("Invalid music gain".into());
    }
    if gain_db == 0.0 {
        return Ok(None);
    }
    let factor = 10.0_f64.powf(gain_db / 20.0);
    let graph = if gain_db > 0.0 {
        format!("alimiter=level_in={factor:.9}:limit=0.98:attack=5:release=50:level=0:latency=1")
    } else {
        format!("volume={factor:.9}")
    };
    Ok(Some(format!("@mm-normalization:lavfi=[{graph}]")))
}

impl<S> NativePlayer<S> {
    pub(super) fn leave_music_mode(&self) -> Result<(), String> {
        self.queued_music.set(None);
        self.music_from.set(None);
        if self.music_mode.get() {
            self.command(&["set", "prefetch-playlist", "no"])?;
            self.command(&["set", "gapless-audio", "weak"])?;
            self.command(&["set", "replaygain", "no"])?;
            self.music_mode.set(false);
        }
        #[cfg(target_os = "android")]
        self.apply_android_carrier(true)?;
        Ok(())
    }

    /// Keep a single authorized successor. An empty address withdraws it.
    /// Use mpv's entry identity, not the URL: two occurrences can share a URL.
    pub fn queue_music(
        &self,
        revision: u64,
        address: &str,
        gain_db: f64,
        source_plugin_id: &str,
    ) -> Result<(), String> {
        let filter = normalization(gain_db)?;
        self.drain_events();
        if revision == 0
            || self.track_revision.get() != revision
            || self.property(c"foreground-mask-protected").as_deref() == Some("yes")
            || self.property(c"path").and_then(|v| audio_url(&v)).is_none()
        {
            return Err("Music queue unavailable".into());
        }
        let tracks: Vec<Value> =
            serde_json::from_str(&self.property(c"track-list").ok_or("Missing tracks")?)
                .map_err(|_| "Invalid tracks")?;
        if !tracks
            .iter()
            .any(|t| t["type"] == "audio" && t["selected"] == true)
            || tracks
                .iter()
                .any(|t| t["type"] == "video" && t["albumart"] != true)
        {
            return Err("Expected audio-only playback".into());
        }
        let next = if address.is_empty() {
            None
        } else {
            Some(audio_url(address).ok_or("Invalid queued music address")?)
        };
        if !self.music_mode.get() {
            self.music_mode.set(true);
            let configured = (|| {
                #[cfg(target_os = "android")]
                self.apply_android_carrier(false)?;
                self.command(&["set", "gapless-audio", "yes"])?;
                self.command(&["set", "replaygain-clip", "no"])?;
                self.command(&["set", "replaygain", "track"])?;
                if let Some(graph) = filter.as_ref().filter(|_| next.is_none()) {
                    self.localize_audio_filters()?;
                    self.command(&["set", "file-local-options/replaygain", "no"])?;
                    self.command(&["af", "add", graph])?;
                }
                Ok::<_, String>(())
            })();
            if let Err(error) = configured {
                let _ = self.leave_music_mode();
                return Err(error);
            }
        }
        self.command(&["playlist-clear"])?;
        self.queued_music.set(None);
        let Some(next) = next else { return Ok(()) };
        let current = self.playlist_entry.get();
        if self
            .property(c"playlist/0/id")
            .and_then(|id| id.parse().ok())
            != Some(current)
        {
            return Err("Music entry changed".into());
        }
        // Per-entry options take effect before mpv submits even the first
        // samples to its gapless output, and are reset when this entry ends.
        let mut options = String::from(
            "vid=no,aid=auto,sid=no,secondary-sid=no,start=0,audio-delay=0,sub-delay=0,secondary-sub-delay=0",
        );
        let next_agent = super::media_user_agent(source_plugin_id);
        if let Some(agent) = next_agent {
            options.push_str(&format!(",user-agent={agent}"));
        }
        // mpv can open the successor before applying its per-file options.
        // Prefetch only when the current request already uses the right UA.
        let default_agent = self.property(c"option-info/user-agent/default-value");
        let expected = next_agent.or(default_agent.as_deref());
        let prefetch = expected.is_some() && self.property(c"user-agent").as_deref() == expected;
        self.command(&[
            "set",
            "prefetch-playlist",
            if prefetch { "yes" } else { "no" },
        ])?;
        if let Some(graph) = filter {
            options.push_str(&format!(",replaygain=no,af-add={graph}"));
        }
        self.command(&["loadfile", next.as_str(), "append", "-1", &options])?;
        if let Some(id) = self
            .property(c"playlist/1/id")
            .and_then(|id| id.parse::<i64>().ok())
            .filter(|id| *id != current)
        {
            self.queued_music.set(Some((id, revision)));
            Ok(())
        } else {
            let _ = self.command(&["playlist-clear"]);
            Err("Missing music playlist entry".into())
        }
    }
}
