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
        Ok(())
    }

    /// Keep a single authorized successor. An empty address withdraws it.
    /// Use mpv's entry identity, not the URL: two occurrences can share a URL.
    pub fn queue_music(&self, revision: u64, address: &str) -> Result<(), String> {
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
                self.command(&["set", "gapless-audio", "yes"])?;
                self.command(&["set", "prefetch-playlist", "yes"])?;
                self.command(&["set", "replaygain-clip", "no"])?;
                self.command(&["set", "replaygain", "track"])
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
        self.command(&[
            "loadfile",
            next.as_str(),
            "append",
            "-1",
            "vid=no,aid=auto,sid=no,start=0,audio-delay=0,sub-delay=0",
        ])?;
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
