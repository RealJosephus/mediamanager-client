use super::Url;

#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct SubtitleSource {
    pub url: String,
    pub vob_sub: Option<SubtitlePair>,
    pub sami: Option<SamiSelection>,
}

#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
pub struct SamiSelection {
    pub channel: Option<u8>,
    pub language: Option<String>,
}

#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
pub struct SubtitlePair {
    pub url: String,
    pub track: u8,
}

fn address(text: &str) -> Result<Url, String> {
    let url = Url::parse(text).map_err(|_| "Invalid subtitle address")?;
    if !matches!(url.scheme(), "http" | "https")
        || url.host().is_none()
        || !url.username().is_empty()
        || url.password().is_some()
        || url.fragment().is_some()
        || text.chars().any(char::is_control)
    {
        return Err("Invalid subtitle address".into());
    }
    Ok(url)
}

impl SubtitleSource {
    pub fn parse(source: &str, movie: Option<&Url>) -> Result<Self, String> {
        let mut item: Self = serde_json::from_str(source).map_err(|_| "Invalid subtitle source")?;
        let url = address(&item.url)?;
        if let Some(sami) = &item.sami
            && (item.vob_sub.is_some()
                || sami.channel.is_some_and(|n| n >= 64)
                || sami
                    .language
                    .as_ref()
                    .is_some_and(|s| s.len() > 128 || s.chars().any(char::is_control)))
        {
            return Err("Invalid SAMI channel".into());
        }
        if let Some(pair) = &mut item.vob_sub {
            let data = address(&pair.url)?;
            if pair.track >= 32
                || url == data
                || url.origin() != data.origin()
                || movie.is_some_and(|video| video.origin() != url.origin())
            {
                return Err("Invalid VobSub file pair".into());
            }
            pair.url = data.into();
        }
        item.url = url.into();
        Ok(item)
    }
}
