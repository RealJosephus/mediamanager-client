use url::Url;
pub mod download;

#[cfg(any(target_os = "linux", target_os = "macos", windows))]
pub mod extractor;

pub struct Policy {
    id: &'static str,
    offline: bool,
    #[cfg_attr(any(target_os = "android", target_os = "ios"), allow(dead_code))]
    sidecar: bool,
    origins: &'static [&'static str],
    delivery: &'static [(&'static str, &'static [&'static str])],
    request: &'static [&'static str],
    response: &'static [&'static str],
    raw: bool,
    api_agent: Option<&'static str>,
    session: Option<(&'static str, &'static [&'static str])>,
}

const POLICIES: &[Policy] = include!(concat!(env!("OUT_DIR"), "/network.rs"));
const ADAPTERS: &[(&str, &[&str])] = include!(concat!(env!("OUT_DIR"), "/adapters.rs"));

/// Scope native media requests to the adapter for the current top-level page.
pub fn allows_page_media(page: &Url, resources: &[&Url]) -> bool {
    fn host(url: &Url) -> Option<&str> {
        if url.scheme() != "https"
            || url.port().is_some()
            || !url.username().is_empty()
            || url.password().is_some()
        {
            return None;
        }
        url.host_str()
    }
    fn under(name: &str, domain: &str) -> bool {
        name == domain || name.strip_suffix(domain).is_some_and(|s| s.ends_with('.'))
    }
    let Some(name) = host(page) else { return false };
    ADAPTERS.iter().any(|(pattern, cdns)| {
        let matches = pattern
            .strip_prefix("*.")
            .map_or(name == *pattern, |suffix| under(name, suffix));
        matches
            && resources.iter().all(|url| {
                host(url).is_some_and(|cdn| cdns.iter().any(|allowed| under(cdn, allowed)))
            })
    })
}
const STANDARD_RESPONSE: &[&str] = &[
    "content-type",
    "content-length",
    "content-range",
    "accept-ranges",
    "etag",
    "last-modified",
    "cache-control",
    "expires",
    "content-disposition",
    "retry-after",
];

fn extension(name: &str) -> bool {
    name.len() <= 63
        && name.as_bytes().first().is_some_and(u8::is_ascii_lowercase)
        && name
            .bytes()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == b'-')
        && ![
            "access-control-",
            "proxy-",
            "sec-",
            "x-forwarded-",
            "x-original-",
            "x-rewrite-",
        ]
        .iter()
        .any(|prefix| name.starts_with(prefix))
        && !matches!(
            name,
            "connection"
                | "content-length"
                | "cookie"
                | "cookie2"
                | "expect"
                | "forwarded"
                | "host"
                | "keep-alive"
                | "origin"
                | "referer"
                | "set-cookie"
                | "set-cookie2"
                | "te"
                | "trailer"
                | "transfer-encoding"
                | "upgrade"
                | "via"
                | "x-real-ip"
                | "x-http-method"
                | "x-http-method-override"
                | "x-method-override"
        )
}

fn valid(url: &Url) -> bool {
    matches!(url.scheme(), "https" | "http")
        && url.has_host()
        && url.username().is_empty()
        && url.password().is_none()
        && url.fragment().is_none()
}

pub fn authorize(id: &str, base: &Url, url: &Url) -> Option<&'static Policy> {
    let policy = POLICIES.iter().find(|p| p.id == id)?;
    if !valid(base) || !valid(url) || base.query().is_some() {
        return None;
    }
    if base.origin() != url.origin() {
        let origin = url.origin().ascii_serialization();
        return (url.scheme() == "https" && policy.origins.contains(&origin.as_str()))
            .then_some(policy);
    }
    let prefix = base.path().trim_end_matches('/');
    let tail = url.path().strip_prefix(prefix)?;
    (tail.is_empty() || tail.starts_with('/')).then_some(policy)
}

impl Policy {
    pub fn allows_download(&self, base: &Url, url: &Url) -> bool {
        self.offline && base.origin() == url.origin() && authorize(self.id, base, url).is_some()
    }

    pub fn api_user_agent(&self) -> Option<&'static str> {
        self.api_agent
    }

    pub fn session_header(
        &self,
        url: &Url,
        pairs: &std::collections::BTreeMap<String, String>,
    ) -> Option<String> {
        let (origin, names) = self.session?;
        if !self.raw
            || !valid(url)
            || url.scheme() != "https"
            || url.origin().ascii_serialization() != origin
            || !self.origins.contains(&origin)
            || !(1..=16).contains(&pairs.len())
        {
            return None;
        }
        let mut output = Vec::new();
        for (name, value) in pairs {
            if !names.contains(&name.as_str())
                || !(1..=64).contains(&name.len())
                || !name
                    .bytes()
                    .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'_' | b'-'))
                || !(1..=4096).contains(&value.len())
                || !value
                    .bytes()
                    .all(|c| c.is_ascii_graphic() && !matches!(c, b'"' | b',' | b';' | b'\\'))
            {
                return None;
            }
            output.push(format!("{name}={value}"));
        }
        Some(output.join("; "))
    }

    pub fn allows_request(&self, name: &str) -> bool {
        matches!(
            name,
            "accept"
                | "accept-language"
                | "authorization"
                | "content-type"
                | "if-match"
                | "if-none-match"
                | "if-modified-since"
                | "if-unmodified-since"
                | "range"
                | "if-range"
        ) || (self.request.contains(&name) && extension(name) && (name != "user-agent" || self.raw))
    }

    pub fn allows_delivery(&self, url: &Url, headers: &[&str]) -> bool {
        let origin = url.origin().ascii_serialization();
        if !valid(url) || url.scheme() != "https" || !self.origins.contains(&origin.as_str()) {
            return false;
        }
        let resource = origin + url.path();
        self.delivery.iter().any(|&(prefix, permitted)| {
            prefix.ends_with('/')
                && resource.strip_prefix(prefix).is_some_and(|id| {
                    !id.is_empty()
                        && id
                            .bytes()
                            .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'_' | b'-'))
                })
                && headers.iter().all(|&name| {
                    matches!(name, "accept" | "accept-language")
                        || (name.starts_with("x-")
                            && self.allows_request(name)
                            && permitted.contains(&name))
                })
        })
    }

    pub fn response_headers(&self) -> impl Iterator<Item = &'static str> {
        STANDARD_RESPONSE.iter().copied().chain(
            self.response
                .iter()
                .copied()
                .filter(|name| extension(name) && !STANDARD_RESPONSE.contains(name)),
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn session_values_are_bound_to_the_manifest_origin() {
        let source = Policy {
            id: "native-source",
            offline: false,
            sidecar: false,
            origins: &["https://api.example.org"],
            delivery: &[],
            request: &[],
            response: &[],
            raw: true,
            api_agent: None,
            session: Some(("https://api.example.org", &["SESSION"])),
        };
        let header = |url: &str, name: &str, value: &str| {
            source.session_header(
                &Url::parse(url).unwrap(),
                &[(name.to_owned(), value.to_owned())].into(),
            )
        };
        let api = "https://api.example.org/user";
        assert_eq!(
            header(api, "SESSION", "one%2Ftwo==").as_deref(),
            Some("SESSION=one%2Ftwo==")
        );
        for url in [
            "https://api.example.org:9000/",
            "http://api.example.org/",
            "https://other.example.org/",
        ] {
            assert!(header(url, "SESSION", "abc").is_none());
        }
        assert!(header(api, "OTHER", "abc").is_none());
        for value in ["", "abc;OTHER=xyz", "x\r\nHost: y", "x,y", "a\\b"] {
            assert!(header(api, "SESSION", value).is_none());
        }
    }

    #[test]
    fn protected_headers_stay_private_even_for_a_malformed_package() {
        for name in [
            "cookie",
            "x-forwarded-host",
            "host",
            "content-length",
            "set-cookie",
            "origin",
            "x-original-url",
            "proxy-authorization",
            "sec-fetch-site",
            "foo:bar",
            "content\r\nfoo",
            "Bad",
        ] {
            assert!(!extension(name), "{name}");
        }
    }
}
