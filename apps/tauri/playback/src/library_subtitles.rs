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
        self.load_subtitle_for(revision, source, title, language, false)
    }

    pub fn load_subtitle_for(
        &self,
        revision: u64,
        source: &str,
        title: &str,
        language: &str,
        secondary: bool,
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
        if item.vob_sub.is_some()
            && (movie.is_none()
                || self.property(c"foreground-mask-protected").as_deref() == Some("yes"))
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
                    let tag = if item.sami.is_some() {
                        if field("codec").as_deref() != Some("sami") {
                            return Err("Expected a SAMI document");
                        }
                        field("lang")
                    } else {
                        None
                    };
                    ids.push((id, tag));
                }
            }
            Ok(ids)
        };
        let mut tracks = ids()?;
        if tracks.is_empty() {
            if let Some(pair) = &item.vob_sub {
                // mpv guesses the SUB by replacing the IDX suffix, preserving
                // the wrong signature. The length prefix quotes the entire URL,
                // including commas and option-like query strings.
                let key = "file-local-options/demuxer-lavf-o";
                let value = format!("sub_name=%{}%{}", pair.url.len(), pair.url);
                self.command(&["set", key, &value])?;
                let added = self.command(&["sub-add", url, "auto"]);
                self.command(&["set", key, ""])?;
                added?;
            } else {
                // 'cached' takes over sid before the caller can choose a
                // slot. Register the source without disturbing either one.
                // A file-level language is a preference, not an override
                // for every channel the document declares.
                let tag = if item.sami.is_some() { "" } else { language };
                let title = if item.sami.is_some() && title.is_empty() {
                    "SAMI"
                } else {
                    title
                };
                self.command(&["sub-add", url, "auto", title, tag])?;
            }
            tracks = ids()?;
        }
        let ordinal = if let Some(sami) = item.sami {
            let base = |tag: &str| {
                tag.split(['-', '_'])
                    .next()
                    .unwrap_or_default()
                    .to_ascii_lowercase()
            };
            let preferred = base(sami.language.as_deref().unwrap_or(language));
            sami.channel.map(usize::from).unwrap_or_else(|| {
                tracks
                    .iter()
                    .position(|(_, tag)| {
                        !preferred.is_empty()
                            && tag.as_deref().is_some_and(|lang| base(lang) == preferred)
                    })
                    .unwrap_or(0)
            })
        } else {
            item.vob_sub.map_or(0, |pair| usize::from(pair.track))
        };
        let id = tracks
            .get(ordinal)
            .map(|&(id, _)| id)
            .ok_or("Subtitle track unavailable")?;
        self.select_track(
            revision,
            if secondary {
                TrackKind::Secondary
            } else {
                TrackKind::Subtitle
            },
            id,
        )?;
        Ok(id)
    }
}
