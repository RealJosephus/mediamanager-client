use super::NativePlayer;
use std::ffi::CString;
use url::Url;

fn audio_url(movie: &str, sidecar: &str) -> Option<Url> {
    let movie = Url::parse(movie).ok()?;
    let url = Url::parse(sidecar).ok()?;
    (matches!(url.scheme(), "https" | "http")
        && url.origin() == movie.origin()
        && url.username().is_empty()
        && url.password().is_none()
        && url.fragment().is_none())
    .then_some(url)
}

impl<S> NativePlayer<S> {
    pub fn load_library_audio(&self, revision: u64, sidecar: &str) -> Result<String, String> {
        self.drain_events();
        if revision == 0
            || self.track_revision.get() != revision
            || self.property(c"foreground-mask-protected").as_deref() == Some("yes")
        {
            return Err("Library audio unavailable".into());
        }
        let url = self
            .property(c"path")
            .and_then(|path| audio_url(&path, sidecar))
            .ok_or("Library audio requires the negotiated video")?;
        let track_ids = || {
            let count = self
                .property(c"track-list/count")
                .and_then(|n| n.parse::<u32>().ok())
                .unwrap_or(0);
            let mut ids = Vec::new();
            for n in 0..count {
                let field =
                    |key| self.property(&CString::new(format!("track-list/{n}/{key}")).ok()?);
                if field("type").as_deref() == Some("audio")
                    && field("external-filename").as_deref() == Some(url.as_str())
                {
                    if let Some(id) = field("id").and_then(|id| id.parse::<u32>().ok()) {
                        ids.push(id);
                    }
                }
            }
            ids
        };
        let mut ids = track_ids();
        if ids.is_empty() {
            self.command(&["audio-add", url.as_str(), "auto", "Audio"])?;
            ids = track_ids();
        }
        if ids.is_empty() {
            return Err("Library audio file contains no audio".into());
        }
        serde_json::to_string(&ids).map_err(|error| error.to_string())
    }
}
