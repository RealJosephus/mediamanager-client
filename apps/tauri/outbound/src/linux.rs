//! Read the desktop's static GSettings proxies without changing process
//! environment or exposing a playback URL to a resolver.
use super::{Endpoint, Rule, address, system_rules};
use percent_encoding::{NON_ALPHANUMERIC, utf8_percent_encode};
use std::collections::HashMap;
use std::ffi::OsString;
use std::io::Read;
use std::net::Ipv6Addr;
use std::process::{Child, Command, Stdio};
use std::sync::Mutex;
use std::time::{Duration, Instant};
use url::Url;

const SCHEMA: &str = "org.gnome.system.proxy";
const LIMIT: u64 = 128 * 1024;
const DEADLINE: Duration = Duration::from_millis(2500);
const REFRESH: Duration = Duration::from_secs(30);

fn desktop_enabled(get: impl Fn(&str) -> Option<OsString>) -> bool {
    // Even an explicitly empty environment value takes precedence. A miss
    // in the system matcher may be an intentional per-scheme exclusion.
    for key in [
        "http_proxy",
        "HTTP_PROXY",
        "https_proxy",
        "HTTPS_PROXY",
        "all_proxy",
        "ALL_PROXY",
    ] {
        if get(key).is_some() {
            return false;
        }
    }
    get("DBUS_SESSION_BUS_ADDRESS").is_some_and(|s| !s.is_empty())
        && get("XDG_CURRENT_DESKTOP").is_some_and(|desktop| {
            desktop
                .to_string_lossy()
                .to_ascii_lowercase()
                .split(':')
                .any(|name| {
                    matches!(
                        name,
                        "gnome"
                            | "gnome-classic"
                            | "ubuntu"
                            | "unity"
                            | "unity7"
                            | "cinnamon"
                            | "x-cinnamon"
                    )
                })
        })
}

struct Reader(Child);

impl Drop for Reader {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

fn read_settings() -> Option<String> {
    let mut child = Reader(
        Command::new("/usr/bin/gsettings")
            .args(["list-recursively", SCHEMA])
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .ok()?,
    );
    let mut pipe = child.0.stdout.take()?.take(LIMIT + 1);
    // Drain concurrently so a long ignore list cannot deadlock the writer.
    let reader = std::thread::Builder::new()
        .spawn(move || {
            let mut text = String::new();
            pipe.read_to_string(&mut text).ok()?;
            (text.len() as u64 <= LIMIT).then_some(text)
        })
        .ok()?;
    let start = Instant::now();
    loop {
        if let Some(status) = child.0.try_wait().ok()? {
            if !status.success() {
                return None;
            }
            if reader.is_finished() {
                return reader.join().ok()?;
            }
        }
        if start.elapsed() >= DEADLINE {
            return None;
        }
        std::thread::sleep(Duration::from_millis(10));
    }
}

// GVariant strings can use either quote style, including in an array.
fn quoted(value: &str) -> Option<(String, &str)> {
    let mut chars = value.chars();
    let quote = chars.next()?;
    if !matches!(quote, '\'' | '"') {
        return None;
    }
    let mut result = String::new();
    while let Some(c) = chars.next() {
        if c == quote {
            return Some((result, chars.as_str()));
        }
        if c != '\\' {
            result.push(c);
            continue;
        }
        result.push(match chars.next()? {
            c @ ('\\' | '"' | '\'') => c,
            'a' => '\x07',
            'b' => '\x08',
            'f' => '\x0c',
            'n' => '\n',
            'r' => '\r',
            't' => '\t',
            'v' => '\x0b',
            kind @ ('u' | 'U') => {
                let mut code = 0;
                for _ in 0..if kind == 'u' { 4 } else { 8 } {
                    code = (code << 4) | chars.next()?.to_digit(16)?;
                }
                char::from_u32(code)?
            }
            _ => return None,
        });
    }
    None
}

fn string(value: &str) -> Option<String> {
    let (text, rest) = quoted(value)?;
    rest.trim().is_empty().then_some(text)
}

fn bypass(value: &str) -> Vec<Rule> {
    let mut rules = Vec::new();
    let Some(mut array) = value.strip_prefix('[').and_then(|s| s.strip_suffix(']')) else {
        return rules; // GVariant prints an empty string array as @as [].
    };
    while let Some((host, rest)) = quoted(array.trim_start()) {
        if !host.contains(',') {
            rules.extend(system_rules(&host));
        }
        let Some(next) = rest.trim_start().strip_prefix(',') else {
            break;
        };
        array = next;
    }
    rules
}

fn gateway(values: &HashMap<String, &str>, scheme: &str) -> Option<String> {
    let field = |key: &str| values.get(&format!("{scheme}.{key}")).copied();
    // A configured but invalid proxy must fail validation in Policy rather
    // than silently opening a direct connection.
    let invalid = || Some(String::new());
    let Some(host) = string(field("host")?) else {
        return invalid();
    };
    if host.is_empty() {
        return None;
    }
    let Some(port) = field("port").unwrap_or("0").parse::<u16>().ok() else {
        return invalid();
    };
    let (protocol, name) = host.split_once("://").unwrap_or(("http", &host));
    let name = if name.parse::<Ipv6Addr>().is_ok() {
        format!("[{name}]")
    } else {
        name.to_owned()
    };
    if name.contains(['@', '/', '\\', '#', '?'])
        || name.contains(':')
            && !name
                .strip_prefix('[')
                .and_then(|s| s.strip_suffix(']'))
                .is_some_and(|s| s.parse::<Ipv6Addr>().is_ok())
    {
        return invalid();
    }
    let suffix = if port == 0 {
        String::new()
    } else {
        format!(":{port}")
    };
    let auth = if scheme == "http" && field("use-authentication") == Some("true") {
        let Some(user) = field("authentication-user").and_then(string) else {
            return invalid();
        };
        let Some(password) = field("authentication-password").and_then(string) else {
            return invalid();
        };
        format!(
            "{}:{}@",
            utf8_percent_encode(&user, NON_ALPHANUMERIC),
            utf8_percent_encode(&password, NON_ALPHANUMERIC)
        )
    } else {
        String::new()
    };
    let url = format!("{protocol}://{auth}{name}{suffix}");
    if Endpoint::parse(&url).is_err() {
        return invalid();
    }
    Some(url)
}

struct Desktop {
    http: Option<String>,
    https: Option<String>,
    bypass: Vec<Rule>,
}

impl Desktop {
    fn parse(text: &str) -> Option<Self> {
        let mut values = HashMap::new();
        for line in text.lines() {
            let Some((group, rest)) = line.split_once(' ') else {
                continue;
            };
            let Some(group) = group.strip_prefix(SCHEMA) else {
                continue;
            };
            let Some((key, value)) = rest.split_once(' ') else {
                continue;
            };
            if !matches!(group, "" | ".http" | ".https") {
                continue;
            }
            values.insert(
                format!("{}.{key}", group.trim_start_matches('.')),
                value.trim(),
            );
        }
        if string(values.get(".mode")?)?.as_str() != "manual" {
            return None;
        }
        let http = gateway(&values, "http");
        let https = if values.get(".use-same-proxy") == Some(&"true") {
            http.clone()
        } else {
            gateway(&values, "https")
        };
        Some(Self {
            http,
            https,
            bypass: bypass(values.get(".ignore-hosts").copied().unwrap_or_default()),
        })
    }

    fn proxy(&self, origin: &str) -> Option<String> {
        let url = Url::parse(origin).ok()?;
        let host = address(url.host_str()?);
        if self
            .bypass
            .iter()
            .any(|rule| rule.matches(host, url.port_or_known_default()))
        {
            return None;
        }
        match url.scheme() {
            "http" => self.http.clone(),
            "https" => self.https.clone(),
            _ => None,
        }
    }
}

pub(super) fn system_proxy(origin: &str) -> Option<String> {
    if !desktop_enabled(|name| std::env::var_os(name)) {
        return None;
    }
    // Fetches for a segmented stream can share a settings snapshot. Never
    // cache a target URL or pass an origin to the settings command.
    static CACHE: Mutex<Option<(Instant, Option<Desktop>)>> = Mutex::new(None);
    let mut cache = CACHE.lock().unwrap_or_else(|error| error.into_inner());
    if cache
        .as_ref()
        .is_none_or(|(time, _)| time.elapsed() >= REFRESH)
    {
        let settings = read_settings().as_deref().and_then(Desktop::parse);
        *cache = Some((Instant::now(), settings));
    }
    cache.as_ref()?.1.as_ref()?.proxy(origin)
}

#[cfg(test)]
mod tests {
    use super::*;
    use base64::{Engine as _, engine::general_purpose::STANDARD};

    const MANUAL: &str = r#"
org.gnome.system.proxy mode 'manual'
org.gnome.system.proxy use-same-proxy false
org.gnome.system.proxy ignore-hosts ['localhost', '10.0.0.0/8', 'fd12::/16', 'site.test', '*.cdn.test:443', '[2001:db8::1]:8096']
org.gnome.system.proxy.http host 'proxy.test'
org.gnome.system.proxy.http port 8080
org.gnome.system.proxy.http use-authentication true
org.gnome.system.proxy.http authentication-user 'a@b'
org.gnome.system.proxy.http authentication-password "p'\\@#%: \u0040"
org.gnome.system.proxy.https host '2001:db8::5'
org.gnome.system.proxy.https port 3128
"#;

    #[test]
    fn desktop_requires_a_session_bus_and_no_explicit_proxy_override() {
        let eligible = |desktop: &str, session: &str, override_key: &str| {
            desktop_enabled(|name| match name {
                "XDG_CURRENT_DESKTOP" => Some(desktop.into()),
                "DBUS_SESSION_BUS_ADDRESS" => Some(session.into()),
                _ if name == override_key => Some(OsString::new()),
                _ => None,
            })
        };
        for desktop in ["GNOME", "Ubuntu:GNOME", "Unity", "X-Cinnamon"] {
            assert!(eligible(desktop, "unix:path=/run/user/1000/bus", ""));
        }
        assert!(!eligible("GNOME", "", ""));
        assert!(!eligible("KDE", "dbus", ""));
        for name in [
            "HTTP_PROXY",
            "http_proxy",
            "HTTPS_PROXY",
            "https_proxy",
            "ALL_PROXY",
            "all_proxy",
        ] {
            assert!(!eligible("GNOME", "dbus", name));
        }
        assert!(eligible("GNOME", "dbus", "no_proxy"));
    }

    #[test]
    fn manual_endpoints_keep_http_authentication_on_the_selected_gateway() {
        let desktop = Desktop::parse(MANUAL).unwrap();
        let http = Endpoint::parse(&desktop.proxy("http://origin.test").unwrap()).unwrap();
        assert_eq!(http.address.as_str(), "http://proxy.test:8080/");
        assert_eq!(
            http.authorization,
            Some(format!("Basic {}", STANDARD.encode("a@b:p'\\@#%: @")))
        );
        assert_eq!(
            desktop.proxy("https://origin.test").as_deref(),
            Some("http://[2001:db8::5]:3128")
        );
        let shared =
            Desktop::parse(&MANUAL.replace("use-same-proxy false", "use-same-proxy true")).unwrap();
        assert_eq!(
            shared.proxy("https://origin.test"),
            desktop.proxy("http://origin.test")
        );
        let tls = Desktop::parse(&MANUAL.replace("2001:db8::5", "https://gateway.test")).unwrap();
        assert_eq!(
            tls.proxy("https://origin.test").as_deref(),
            Some("https://gateway.test:3128")
        );
    }

    #[test]
    fn desktop_bypass_respects_dns_labels_networks_and_ports() {
        let desktop = Desktop::parse(MANUAL).unwrap();
        for url in [
            "https://site.test",
            "https://deep.site.test",
            "http://10.1.1.1",
            "https://[fd12::1234]",
            "https://a.cdn.test",
            "http://[2001:db8::1]:8096",
        ] {
            assert!(desktop.proxy(url).is_none(), "{url}");
        }
        for url in [
            "https://notsite.test",
            "https://site.test.example",
            "http://a.cdn.test",
            "http://[2001:db8::1]",
        ] {
            assert!(desktop.proxy(url).is_some(), "{url}");
        }
    }

    #[test]
    fn no_pac_or_disabled_proxy_and_no_direct_fallback_on_bad_manual_settings() {
        assert!(Desktop::parse(&MANUAL.replace("'manual'", "'auto'")).is_none());
        assert!(Desktop::parse(&MANUAL.replace("'manual'", "'none'")).is_none());
        for host in [
            "gateway.test/private",
            "evil@example.org",
            "socks5://gateway.test",
            "evil.test:3128",
        ] {
            let desktop = Desktop::parse(&MANUAL.replace("proxy.test", host)).unwrap();
            let value = desktop.proxy("http://origin.test").unwrap();
            assert!(Endpoint::parse(&value).is_err());
        }
        let desktop = Desktop::parse(&MANUAL.replace("host 'proxy.test'", "host ''")).unwrap();
        assert!(desktop.proxy("http://origin.test").is_none());
        assert!(desktop.proxy("https://origin.test").is_some());
    }
}
