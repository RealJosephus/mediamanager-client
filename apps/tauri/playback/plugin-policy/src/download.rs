//! Offline downloads must be the same representation across every byte checkpoint.
use std::time::Duration;

pub fn validator(etag: Option<&str>, modified: Option<&str>, sent: Option<&str>) -> Option<String> {
    if let Some(tag) = etag {
        let opaque = tag.strip_prefix('"')?.strip_suffix('"')?;
        return opaque
            .bytes()
            .all(|byte| matches!(byte, 0x21 | 0x23..=0x7e))
            .then(|| tag.into());
    }
    let raw = modified?;
    let time = httpdate::parse_http_date(raw).ok()?;
    let sent = httpdate::parse_http_date(sent?).ok()?;
    (httpdate::fmt_http_date(time) == raw
        && sent.duration_since(time).ok()? >= Duration::from_secs(60))
    .then(|| raw.into())
}

fn decimal(value: &str) -> Option<u64> {
    if value.is_empty() || !value.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    value.parse().ok().filter(|n| *n < (1 << 53))
}

pub fn range_total(header: &str, bytes: u64, previous_total: Option<u64>) -> Option<u64> {
    let (unit, rest) = header.split_once(' ')?;
    let (range, size) = rest.split_once('/')?;
    let (start, end) = range.split_once('-')?;
    let total = decimal(size)?;
    (unit.eq_ignore_ascii_case("bytes")
        && decimal(start)? == bytes
        && bytes < total
        && decimal(end)? + 1 == total
        && previous_total.is_none_or(|value| value == total))
    .then_some(total)
}

pub fn valid_body(content_type: Option<&str>, encoding: Option<&str>) -> bool {
    if !encoding.is_none_or(|value| value.eq_ignore_ascii_case("identity")) {
        return false;
    }
    let mime = content_type
        .unwrap_or("")
        .split(';')
        .next()
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase();
    !(mime.starts_with("text/")
        || mime.ends_with("json")
        || mime.ends_with("xml")
        || mime.contains("mpegurl")
        || mime == "application/xspf+xml"
        || mime == "application/dash+xml")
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
        assert!(validator(None, Some(modified), Some(modified)).is_none());
        assert_eq!(
            validator(None, Some(modified), Some(sent)).as_deref(),
            Some(modified)
        );
    }
    #[test]
    fn the_partial_response_must_cover_the_exact_remaining_bytes() {
        assert_eq!(range_total("bytes 3-7/8", 3, None), Some(8));
        assert_eq!(range_total("bytes 3-7/8", 3, Some(8)), Some(8));
        for range in [
            "bytes +3-7/8",
            "bytes 2-7/8",
            "bytes 3-6/8",
            "bytes 3-7/*",
            "bytes 3-8/9",
        ] {
            assert!(range_total(range, 3, Some(8)).is_none());
        }
        assert!(!valid_body(Some("text/html; charset=UTF-8"), None));
        assert!(!valid_body(Some("application/problem+json"), None));
        assert!(!valid_body(Some("application/x-mpegURL"), None));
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
