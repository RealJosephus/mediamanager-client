use super::NativePlayer;
use std::ffi::CString;
use url::Url;

fn guid(value: &str) -> bool {
    let digits = value.replace('-', "");
    (value.len() == 32 || (value.len() == 36 && [8, 13, 18, 23].iter().all(|i| value.as_bytes()[*i] == b'-')))
        && digits.len() == 32 && digits.bytes().all(|byte| byte.is_ascii_hexdigit())
}

// The bridge accepts only a row number and format. The active authorized video supplies
// the server, API prefix, item, edition and user token for this one documented route.
fn audio_url(movie: &str, index: u32, format: &str) -> Option<Url> {
    let mut url = Url::parse(movie).ok()?;
    if !matches!(format, "mka" | "flac" | "dts") || !matches!(url.scheme(), "https" | "http")
        || url.host().is_none() || !url.username().is_empty() || url.password().is_some() || url.fragment().is_some() {
        return None;
    }
    let mut parts = url.path_segments()?.rev();
    if parts.next()? != "stream" || !guid(parts.next()?) || parts.next()? != "Videos" { return None; }
    let query = |key| url.query_pairs().find(|(k, _)| k == key).map(|(_, v)| v.into_owned());
    let source = query("MediaSourceId")?;
    let token = query("ApiKey")?;
    if query("Static")?.as_str() != "true" || !guid(&source) || token.is_empty() { return None; }
    url.path_segments_mut().ok()?.pop().push(&source).push("Audios").push(&index.to_string()).push(&format!("Stream.{format}"));
    url.set_query(None);
    url.query_pairs_mut().append_pair("ApiKey", &token);
    Some(url)
}

impl<S> NativePlayer<S> {
    pub fn load_library_audio(&self, revision: u64, index: u32, format: &str) -> Result<String, String> {
        self.drain_events();
        if revision == 0 || self.track_revision.get() != revision
            || self.property(c"foreground-mask-protected").as_deref() == Some("yes") {
            return Err("Library audio unavailable".into());
        }
        let url = self.property(c"path").and_then(|path| audio_url(&path, index, format))
            .ok_or("Library audio requires the negotiated video")?;
        let track_ids = || {
            let count = self.property(c"track-list/count").and_then(|n| n.parse::<u32>().ok()).unwrap_or(0);
            let mut ids = Vec::new();
            for n in 0..count {
                let field = |key| self.property(&CString::new(format!("track-list/{n}/{key}")).ok()?);
                if field("type").as_deref() == Some("audio") && field("external-filename").as_deref() == Some(url.as_str()) {
                    if let Some(id) = field("id").and_then(|id| id.parse::<u32>().ok()) { ids.push(id); }
                }
            }
            ids
        };
        let mut ids = track_ids();
        if ids.is_empty() {
            self.command(&["audio-add", url.as_str(), "auto", "Audio"])?;
            ids = track_ids();
        }
        if ids.is_empty() { return Err("Library audio file contains no audio".into()); }
        serde_json::to_string(&ids).map_err(|error| error.to_string())
    }
}
