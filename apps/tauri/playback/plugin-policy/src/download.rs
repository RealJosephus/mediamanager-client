//! Offline downloads must be the same representation across every byte checkpoint.
use std::collections::BTreeMap;
use std::time::Duration;

fn tag_syntax(tag: &str) -> bool {
    tag.strip_prefix('"')
        .and_then(|value| value.strip_suffix('"'))
        .is_some_and(|opaque| {
            opaque
                .bytes()
                .all(|byte| matches!(byte, 0x21 | 0x23..=0x7e))
        })
}

fn date_syntax(date: &str) -> bool {
    httpdate::parse_http_date(date).is_ok_and(|time| httpdate::fmt_http_date(time) == date)
}

pub fn valid_version(etag: Option<&str>, modified: Option<&str>) -> bool {
    etag.is_none_or(|tag| tag_syntax(tag.strip_prefix("W/").unwrap_or(tag)))
        && modified.is_none_or(date_syntax)
}

pub fn validator(etag: Option<&str>, modified: Option<&str>, sent: Option<&str>) -> Option<String> {
    if let Some(tag) = etag {
        return tag_syntax(tag).then(|| tag.into());
    }
    let raw = modified?;
    let time = httpdate::parse_http_date(raw).ok()?;
    let date = sent?;
    let sent = httpdate::parse_http_date(date).ok()?;
    (httpdate::fmt_http_date(time) == raw
        && httpdate::fmt_http_date(sent) == date
        && sent.duration_since(time).ok()? >= Duration::from_secs(60))
    .then(|| raw.into())
}

pub fn decimal(value: &str) -> Option<u64> {
    if value.is_empty() || !value.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    value.parse().ok().filter(|n| *n < (1 << 53))
}

/// Exclusive end of this response and length of the original file.
pub fn partial_range(header: &str, bytes: u64, previous_total: Option<u64>) -> Option<(u64, u64)> {
    let (unit, rest) = header.split_once(' ')?;
    let (range, size) = rest.split_once('/')?;
    let (start, end) = range.split_once('-')?;
    let total = decimal(size)?;
    let last = decimal(end)?;
    (unit.eq_ignore_ascii_case("bytes")
        && decimal(start)? == bytes
        && bytes <= last
        && last < total
        && previous_total.is_none_or(|value| value == total))
    .then_some((last + 1, total))
}

const RANGE_FIELDS: [&str; 10] = [
    "windowRange",
    "rawBytes",
    "sourceTag",
    "sourceModified",
    "tracks",
    "layout",
    "delivery",
    "retainedBytes",
    "removedBytes",
    "removedTracks",
];

/// Older plugins omit the optional relay origin. It cannot replace a required field.
pub fn valid_range_fields(fields: &BTreeMap<String, String>) -> bool {
    fields.len() == RANGE_FIELDS.len() + usize::from(fields.contains_key("storageOrigin"))
        && RANGE_FIELDS.iter().all(|key| fields.contains_key(*key))
}

/// Called only for fields present in the response, using the source's semantic keys.
pub fn original_field(key: &str, value: &[u8]) -> bool {
    key == "delivery"
        || (key == "removedBytes" && !value.is_empty() && value.iter().all(|b| *b == b'0'))
        || (key == "storageOrigin"
            && value.len() == 43
            && value
                .iter()
                .all(|b| b.is_ascii_alphanumeric() || matches!(*b, b'-' | b'_'))
            && b"AEIMQUYcgkosw048".contains(&value[42]))
}

fn media_token(c: char) -> bool {
    c.is_ascii_alphanumeric() || "!#$%&'*+-.^_\x60|~".contains(c)
}

// Content-Type is a single field. Commas and semicolons are data inside a
// quoted parameter, even when a quoted pair precedes the separator.
fn valid_parameters(mut rest: &str) -> bool {
    while let Some(tail) = rest.strip_prefix(';') {
        rest = tail.trim_start_matches([' ', '\t']);
        if rest.is_empty() || rest.starts_with(';') {
            continue;
        }
        let name_end = rest.trim_start_matches(media_token);
        if name_end.len() == rest.len() {
            return false;
        }
        let Some(value) = name_end.trim_start_matches([' ', '\t']).strip_prefix('=') else {
            return false;
        };
        let value = value.trim_start_matches([' ', '\t']);
        if let Some(quoted) = value.strip_prefix('"') {
            let mut chars = quoted.chars();
            loop {
                match chars.next() {
                    Some('"') => break,
                    Some('\\') if chars.next().is_none() => return false,
                    None => return false,
                    _ => {}
                }
            }
            rest = chars.as_str();
        } else {
            rest = value.trim_start_matches(media_token);
            if rest.len() == value.len() {
                return false;
            }
        }
        rest = rest.trim_start_matches([' ', '\t']);
    }
    rest.is_empty()
}

pub fn valid_body(content_type: Option<&str>, encoding: Option<&str>) -> bool {
    if !encoding.is_none_or(|value| value.eq_ignore_ascii_case("identity")) {
        return false;
    }
    let value = content_type.unwrap_or("application/octet-stream");
    let (base, parameters) = value.split_at(value.find(';').unwrap_or(value.len()));
    if !valid_parameters(parameters) {
        return false;
    }
    let mime = base.trim().to_ascii_lowercase();
    let Some((kind, subtype)) = mime.split_once('/') else {
        return false;
    };
    !(kind.is_empty()
        || subtype.is_empty()
        || !kind.chars().all(media_token)
        || !subtype.chars().all(media_token)
        || mime.starts_with("text/")
        || mime.starts_with("multipart/")
        || mime.ends_with("json")
        || mime.ends_with("xml")
        || mime.contains("mpegurl")
        || mime == "audio/x-scpls")
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn only_a_strong_validator_allows_resuming() {
        let modified = "Sun, 06 Nov 1994 08:49:37 GMT";
        let sent = "Sun, 06 Nov 1994 08:50:37 GMT";
        assert_eq!(
            validator(Some("\"version\""), None, None).as_deref(),
            Some("\"version\"")
        );
        assert!(validator(Some("W/\"weak\""), Some(modified), Some(sent)).is_none());
        assert!(valid_version(Some("W/\"one,two\""), Some(modified)));
        assert!(!valid_version(Some("\"one\", \"two\""), Some(modified)));
        assert!(!valid_version(None, Some("1994-11-06")));
        assert!(validator(None, Some(modified), Some("Sunday, 06-Nov-94 08:50:37 GMT")).is_none());
        assert!(validator(None, Some(modified), Some(modified)).is_none());
        assert_eq!(
            validator(None, Some(modified), Some(sent)).as_deref(),
            Some(modified)
        );
    }
    #[test]
    fn capped_responses_must_advance_from_the_requested_offset_and_preserve_total() {
        assert_eq!(partial_range("bytes 3-7/8", 3, None), Some((8, 8)));
        assert_eq!(partial_range("bytes 3-6/8", 3, Some(8)), Some((7, 8)));
        assert_eq!(partial_range("bytes 7-7/8", 7, Some(8)), Some((8, 8)));
        assert!(partial_range("bytes 3-6/9007199254740992", 3, None).is_none());
        for range in [
            "bytes +3-7/8",
            "bytes 2-7/8",
            "bytes 3-2/8",
            "bytes 3-8/8",
            "bytes 3-4/8,5-7/8",
            "bytes 3-7/*",
            "bytes 3-8/9",
        ] {
            assert!(partial_range(range, 3, Some(8)).is_none());
        }
    }
    #[test]
    fn a_relay_origin_is_optional_and_cannot_authorize_resume() {
        let mut fields = RANGE_FIELDS
            .into_iter()
            .map(|key| (key.to_owned(), format!("Test-{key}")))
            .collect::<BTreeMap<_, _>>();
        assert!(valid_range_fields(&fields));
        fields.insert("storageOrigin".into(), "Test-Origin".into());
        assert!(valid_range_fields(&fields));
        fields.remove("sourceTag");
        assert!(!valid_range_fields(&fields));
        fields.insert("unknown".into(), "Test-Other".into());
        assert!(!valid_range_fields(&fields));
        assert!(original_field("storageOrigin", &[b'A'; 43]));
        assert!(!original_field("storageOrigin", &[b'B'; 43]));
        assert!(!original_field("storageOrigin", &[b'A'; 44]));
        assert!(!original_field("storageOrigin", &[b','; 43]));
        assert!(validator(None, None, None).is_none());
    }

    #[test]
    fn only_a_single_original_body_can_be_saved() {
        assert!(original_field("delivery", b"server"));
        assert!(original_field("removedBytes", b"000"));
        for value in ["1", "", "00,0", "-0", "0.0"] {
            assert!(!original_field("removedBytes", value.as_bytes()));
        }
        for field in [
            "rawBytes",
            "removedTracks",
            "windowRange",
            "sourceModified",
            "sourceTag",
            "layout",
            "tracks",
            "retainedBytes",
        ] {
            assert!(!original_field(field, b"0"));
        }
        assert!(!valid_body(Some("text/html; charset=UTF-8"), None));
        assert!(!valid_body(Some("application/problem+json"), None));
        assert!(!valid_body(Some("application/x-mpegURL"), None));
        assert!(!valid_body(
            Some("video/mp4; charset=UTF-8, video/mp4"),
            None
        ));
        assert!(!valid_body(Some("multipart/byteranges; boundary=a"), None));
        assert!(!valid_body(Some("audio/x-scpls"), None));
        assert!(valid_body(
            Some("video/mp4; codecs=\"avc1,mp4a\""),
            Some("identity")
        ));
        assert!(valid_body(
            Some("video/mp4; codecs=\"avc1,mp4a\"; note=\"a\\\",audio/mp4\""),
            None
        ));
        assert!(!valid_body(Some("video/mp4; codecs=\"avc1,mp4a"), None));
        assert!(!valid_body(Some("video/mp4; profile=main,video/mp4"), None));
        assert!(!valid_body(Some("video/mp4; note=\"a,b\",audio/aac"), None));
        assert!(!valid_body(Some("video/mp4"), Some("gzip")));
        assert!(valid_body(Some("application/octet-stream"), None));
    }
    #[test]
    fn download_permission_is_compiled_from_the_source_manifest_and_bound_to_its_origin() {
        let root = url::Url::parse("https://server.invalid/root").unwrap();
        let mut allowed = 0;
        for policy in super::super::POLICIES {
            if policy.allows_download(&root, &root.join("/root/film").unwrap()) {
                allowed += 1;
                assert!(!policy.allows_download(&root, &root.join("/rooted/film").unwrap()));
                assert!(!policy.allows_download(
                    &root,
                    &url::Url::parse("https://other.invalid/root/film").unwrap()
                ));
            }
        }
        assert!(allowed > 0);
    }
}
