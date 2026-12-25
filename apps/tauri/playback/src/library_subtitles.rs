use super::{NativePlayer, TrackKind};
use std::ffi::CString;
use url::Url;

#[path = "../subtitle_source.rs"]
mod subtitle_source;
use subtitle_source::SubtitleSource;

impl<S> NativePlayer<S> {
    pub fn load_subtitle(
        &self,
        revision: u64,
        source: &str,
        title: &str,
        language: &str,
    ) -> Result<u32, String> {
        self.drain_events();
        if revision == 0 || self.track_revision.get() != revision {
            return Err("The selected media has changed".into());
        }
        let movie = self
            .property(c"path")
            .and_then(|path| Url::parse(&path).ok());
        let item = SubtitleSource::parse(source, movie.as_ref())?;
        let url = item.url.as_str();
        if let Some(pair) = item.vob_sub {
            if movie.is_none()
                || self.property(c"foreground-mask-protected").as_deref() == Some("yes")
            {
                return Err("VobSub requires the negotiated video".into());
            }
            let ids = || {
                let count = self
                    .property(c"track-list/count")
                    .and_then(|value| value.parse::<u32>().ok())
                    .unwrap_or_default();
                let mut ids = Vec::new();
                for n in 0..count {
                    let field =
                        |key| self.property(&CString::new(format!("track-list/{n}/{key}")).ok()?);
                    if field("type").as_deref() == Some("sub")
                        && field("external-filename").as_deref() == Some(url)
                        && let Some(id) = field("id").and_then(|id| id.parse::<u32>().ok())
                    {
                        ids.push(id);
                    }
                }
                ids
            };
            let mut tracks = ids();
            if tracks.is_empty() {
                // mpv guesses the SUB by replacing the IDX suffix, preserving
                // the wrong signature. The length prefix quotes the entire URL,
                // including commas and option-like query strings.
                let key = "file-local-options/demuxer-lavf-o";
                let value = format!("sub_name=%{}%{}", pair.url.len(), pair.url);
                self.command(&["set", key, &value])?;
                let added = self.command(&["sub-add", url, "auto"]);
                self.command(&["set", key, ""])?;
                added?;
                tracks = ids();
            }
            let id = tracks
                .get(usize::from(pair.track))
                .copied()
                .ok_or("VobSub track unavailable")?;
            self.select_track(revision, TrackKind::Subtitle, id)?;
            return Ok(id);
        }
        self.change_subtitle(&["sub-add", url, "cached", title, language])?;
        self.property(c"current-tracks/sub/id")
            .and_then(|id| id.parse().ok())
            .ok_or_else(|| "The requested subtitle could not be selected".into())
    }
}
