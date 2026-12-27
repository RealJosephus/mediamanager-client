//! Windows Internet Settings may list a shared server or distinct proxies
//! for each destination protocol. Check overrides before resolving a host.
use super::{Rule, address};
use url::Url;

fn wildcard(pattern: &str, host: &str) -> bool {
    let Some((prefix, rest)) = pattern.split_once('*') else {
        return false;
    };
    let Some(mut tail) = host.strip_prefix(prefix) else {
        return false;
    };
    let mut parts = rest.split('*').peekable();
    while let Some(part) = parts.next() {
        if parts.peek().is_none() {
            return tail.ends_with(part);
        }
        let Some((_, rest)) = tail.split_once(part) else {
            return false;
        };
        tail = rest;
    }
    false
}

fn bypass(url: &Url, list: &str) -> bool {
    let host = address(url.host_str().unwrap_or_default());
    list.split([';', ' ', '\t'])
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .any(|entry| {
            if entry.eq_ignore_ascii_case("<local>") {
                return !host.contains(['.', ':']);
            }
            if let Ok(rule) = Rule::parse(entry) {
                return rule.matches(host, url.port_or_known_default());
            }
            wildcard(&entry.to_ascii_lowercase(), host)
        })
}

fn resolve(url: &Url, servers: &str, exclusions: &str) -> Option<String> {
    if bypass(url, exclusions) {
        return None;
    }
    let mut selected = None;
    for entry in servers
        .split([';', ' ', '\t'])
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        if let Some((scheme, value)) = entry.split_once('=') {
            if scheme.eq_ignore_ascii_case(url.scheme()) {
                selected = Some(value);
                break;
            }
        } else if selected.is_none() {
            selected = Some(entry);
        }
    }
    selected.map(|server| {
        if server.contains("://") {
            server.to_owned()
        } else {
            format!("http://{server}")
        }
    })
}

pub(super) fn system_proxy(url: &Url) -> Option<String> {
    let key = windows_registry::CURRENT_USER
        .open(r"Software\Microsoft\Windows\CurrentVersion\Internet Settings")
        .ok()?;
    if key.get_u32("ProxyEnable").ok()? == 0 {
        return None;
    }
    let servers = key.get_string("ProxyServer").ok()?;
    let exclusions = key.get_string("ProxyOverride").unwrap_or_default();
    resolve(url, &servers, &exclusions)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn protocol_map_and_short_names_respect_windows_overrides() {
        let proxy = |url: &str| {
            resolve(
                &Url::parse(url).unwrap(),
                "http=plain.invalid:3128;https=https://secure.invalid:8443",
                "<local>;*.local.invalid;10.*;nas.invalid:8096;[2001:db8::1]",
            )
        };
        assert_eq!(
            proxy("https://source.invalid").as_deref(),
            Some("https://secure.invalid:8443")
        );
        assert_eq!(
            proxy("http://nas.invalid:9999").as_deref(),
            Some("http://plain.invalid:3128")
        );
        assert!(proxy("http://nas").is_none());
        assert!(proxy("https://media.local.invalid").is_none());
        assert!(proxy("http://10.2.0.4").is_none());
        assert!(proxy("http://nas.invalid:8096").is_none());
        assert!(proxy("http://[2001:db8::1]").is_none());
        assert!(proxy("http://notlocal.invalid").is_some());
        assert_eq!(
            resolve(
                &Url::parse("https://media.invalid").unwrap(),
                "shared.invalid:8080",
                ""
            )
            .as_deref(),
            Some("http://shared.invalid:8080")
        );
    }
}
