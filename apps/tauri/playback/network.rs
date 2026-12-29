use serde::Deserialize;
#[cfg(any(target_os = "android", target_os = "ios"))]
use tauri::Url;

#[cfg(any(target_os = "android", target_os = "ios"))]
#[path = "subtitle_source.rs"]
mod subtitle_source;
#[cfg(any(target_os = "android", target_os = "ios"))]
pub use subtitle_source::SubtitleSource;

pub fn media_url(value: &str) -> Result<tauri::Url, String> {
    let url = tauri::Url::parse(value).map_err(|_| "Invalid media address")?;
    if !matches!(url.scheme(), "http" | "https")
        || url.host().is_none()
        || !url.username().is_empty()
        || url.password().is_some()
        || url.fragment().is_some()
    {
        return Err("Invalid media address".into());
    }
    Ok(url)
}

#[derive(Deserialize, serde::Serialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct HeadsetMovie {
    pub session_id: String,
    pub layout_key: String,
    pub allows_depth: bool,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct NetworkMedia {
    #[serde(rename = "expiresAtMs")]
    pub expires_at_ms: Option<u64>,
    #[serde(default, rename = "protectedContent")]
    pub protected_content: bool,
    #[serde(rename = "headsetMovie")]
    pub headset_movie: Option<HeadsetMovie>,
    #[serde(rename = "mediaReferrer")]
    pub media_referrer: Option<String>,
    #[serde(rename = "sourcePluginId")]
    pub source_plugin_id: Option<String>,
    #[serde(rename = "localRecovery")]
    pub local_recovery: Option<String>,
    pub url: String,
    pub title: String,
    pub seconds: f64,
    pub paused: bool,
}

impl NetworkMedia {
    pub fn validate(&self) -> Result<tauri::Url, String> {
        if let Some(deadline) = self.expires_at_ms
            && (deadline > 9_007_199_254_740_991
                || std::time::UNIX_EPOCH
                    .elapsed()
                    .map_or(true, |now| now.as_millis() >= u128::from(deadline)))
        {
            return Err("expired".into());
        }
        if !self.seconds.is_finite() || self.seconds < 0.0 || self.title.trim().is_empty() {
            return Err("Invalid network playback state".into());
        }
        media_url(&self.url)
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct RemoteSubtitle {
    pub source: String,
    pub title: String,
    pub language: String,
    pub revision: u64,
}
