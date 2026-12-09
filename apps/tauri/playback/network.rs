use serde::Deserialize;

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

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct NetworkMedia {
    pub url: String,
    pub title: String,
    pub seconds: f64,
    pub paused: bool,
}

impl NetworkMedia {
    pub fn validate(&self) -> Result<tauri::Url, String> {
        if !self.seconds.is_finite() || self.seconds < 0.0 || self.title.trim().is_empty() {
            return Err("Invalid network playback state".into());
        }
        media_url(&self.url)
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct RemoteSubtitle {
    pub url: String,
    pub title: String,
    pub language: String,
    pub revision: u64,
}
