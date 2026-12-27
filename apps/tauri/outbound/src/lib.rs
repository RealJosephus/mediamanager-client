//! Shared, host-owned HTTP policy for native requests and media playback.
use base64::{Engine as _, engine::general_purpose::STANDARD};
use hyper_util::client::proxy::matcher::Matcher;
use ipnet::IpNet;
use percent_encoding::percent_decode_str;
use serde::{Deserialize, Serialize};
use std::net::IpAddr;
use std::sync::{Arc, LazyLock, RwLock};
use url::{Host, Url};

#[cfg(target_os = "linux")]
mod linux;
mod relay;
#[cfg(any(target_os = "linux", target_os = "macos", windows))]
pub use relay::ExtractionProxy;
pub use relay::{bridge, bridge_realm};
#[cfg(target_os = "android")]
pub mod android;
#[cfg(target_vendor = "apple")]
mod apple;
#[cfg(test)]
mod tests;
#[cfg(windows)]
mod windows;

#[derive(Clone, Copy, Default, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Mode {
    #[default]
    System,
    Manual,
    Direct,
}

// Deliberately omit Debug. Userinfo belongs exclusively to the host.
#[derive(Clone, Default, PartialEq, Eq, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Settings {
    pub mode: Mode,
    pub url: String,
    pub bypass: String,
}

struct Endpoint {
    address: Url,
    authorization: Option<String>,
}

const INVALID: &str = "Invalid outbound proxy";
const INVALID_RULE: &str = "Invalid proxy bypass rule";

impl Endpoint {
    fn parse(value: &str) -> Result<Self, String> {
        if value.len() > 4096
            || value.contains(['\\', '?', '#'])
            || value.matches('@').count() > 1
            || value.trim_end_matches('/').ends_with(':')
            || value.ends_with("//")
            || value.chars().any(|c| c.is_whitespace() || c.is_control())
            || !value.split_once("://").is_some_and(|(_, rest)| {
                !rest.trim_end_matches('/').contains('/') && !rest.starts_with('/')
            })
        {
            return Err(INVALID.into());
        }
        let mut address = Url::parse(value).map_err(|_| INVALID)?;
        if !matches!(address.scheme(), "http" | "https")
            || !address.has_host()
            || address.port() == Some(0)
            || address.path() != "/"
            || value.contains('@') && address.username().is_empty()
            || matches!(address.host(), Some(Host::Domain(domain)) if !domain_valid(domain.trim_end_matches('.')))
        {
            return Err(INVALID.into());
        }
        let bytes = value.as_bytes();
        if bytes.iter().enumerate().any(|(i, &byte)| {
            byte == b'%'
                && (!bytes.get(i + 1).is_some_and(u8::is_ascii_hexdigit)
                    || !bytes.get(i + 2).is_some_and(u8::is_ascii_hexdigit))
        }) {
            return Err(INVALID.into());
        }
        let authorization = if address.username().is_empty() {
            None
        } else {
            let user = percent_decode_str(address.username())
                .decode_utf8()
                .map_err(|_| INVALID)?;
            let password = percent_decode_str(address.password().unwrap_or_default())
                .decode_utf8()
                .map_err(|_| INVALID)?;
            if user.contains(':') || user.chars().chain(password.chars()).any(char::is_control) {
                return Err(INVALID.into());
            }
            Some(format!(
                "Basic {}",
                STANDARD.encode(format!("{user}:{password}"))
            ))
        };
        address.set_password(None).map_err(|_| INVALID)?;
        address.set_username("").map_err(|_| INVALID)?;
        Ok(Self {
            address,
            authorization,
        })
    }
}

enum Target {
    Any,
    Exact(String),
    Tree(String, bool),
    Network(IpNet),
}

struct Rule {
    target: Target,
    port: Option<u16>,
}

fn address(host: &str) -> &str {
    host.trim_matches(['[', ']']).trim_end_matches('.')
}

fn loopback(host: &str) -> bool {
    host == "localhost"
        || host.ends_with(".localhost")
        || host
            .parse::<IpAddr>()
            .is_ok_and(|ip| ip.to_canonical().is_loopback())
}

fn domain_valid(domain: &str) -> bool {
    domain.len() <= 253
        && domain.split('.').all(|label| {
            !label.is_empty()
                && label.len() <= 63
                && !label.starts_with('-')
                && !label.ends_with('-')
                && label
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
        })
}

impl Rule {
    fn parse(value: &str) -> Result<Self, String> {
        if value == "*" {
            return Ok(Self {
                target: Target::Any,
                port: None,
            });
        }
        let (name, port) = if let Some(bracket) = value.strip_prefix('[') {
            let (ip, rest) = bracket.split_once(']').ok_or(INVALID_RULE)?;
            if ip.parse::<std::net::Ipv6Addr>().is_err() {
                return Err(INVALID_RULE.into());
            }
            (
                ip,
                if rest.is_empty() {
                    None
                } else {
                    Some(rest.strip_prefix(':').ok_or(INVALID_RULE)?)
                },
            )
        } else if value.parse::<IpAddr>().is_ok() || value.parse::<IpNet>().is_ok() {
            (value, None)
        } else if let Some((name, port)) = value.rsplit_once(':') {
            (name, Some(port))
        } else {
            (value, None)
        };
        let port = port
            .map(|p| p.parse::<u16>().ok().filter(|n| *n > 0).ok_or(INVALID_RULE))
            .transpose()?;
        let target = if let Ok(net) = name.parse::<IpNet>() {
            Target::Network(net)
        } else if let Ok(ip) = name.parse::<IpAddr>() {
            Target::Exact(ip.to_string())
        } else {
            let bare = name
                .strip_prefix("*.")
                .or_else(|| name.strip_prefix('.'))
                .unwrap_or(name)
                .trim_end_matches('.');
            if bare.is_empty() || bare.contains(['*', '/', '%', ':']) {
                return Err(INVALID_RULE.into());
            }
            let Host::Domain(domain) = Host::parse(bare).map_err(|_| INVALID_RULE)? else {
                return Err(INVALID_RULE.into());
            };
            if !domain_valid(&domain) {
                return Err(INVALID_RULE.into());
            }
            if name.starts_with("*.") || name.starts_with('.') {
                Target::Tree(domain, name.starts_with('.'))
            } else {
                Target::Exact(domain)
            }
        };
        Ok(Self { target, port })
    }

    fn matches(&self, host: &str, port: Option<u16>) -> bool {
        if self.port.is_some() && self.port != port {
            return false;
        }
        match &self.target {
            Target::Any => true,
            Target::Exact(name) => name == host,
            Target::Tree(name, root) => {
                (*root && name == host)
                    || host
                        .strip_suffix(name.as_str())
                        .is_some_and(|prefix| prefix.ends_with('.'))
            }
            Target::Network(net) => host.parse::<IpAddr>().is_ok_and(|ip| net.contains(&ip)),
        }
    }
}

fn system_rules(value: &str) -> Vec<Rule> {
    // NO_PROXY uses suffix matching for bare domains, unlike the host's manual
    // exact-domain rules. Also apply it to mobile platform proxy fallbacks.
    value
        .split(',')
        .filter_map(|s| Rule::parse(s.trim()).ok())
        .map(|mut rule| {
            if let Target::Exact(name) = &rule.target
                && name.parse::<IpAddr>().is_err()
            {
                rule.target = Target::Tree(name.clone(), true);
            }
            rule
        })
        .collect()
}

pub struct Policy {
    settings: Settings,
    manual: Option<Endpoint>,
    rules: Vec<Rule>,
    system: Matcher,
}

impl Policy {
    pub fn new(mut settings: Settings) -> Result<Self, String> {
        if settings.mode != Mode::Manual {
            settings.url.clear();
            settings.bypass.clear();
        }
        let manual = if settings.url.is_empty() && settings.mode != Mode::Manual {
            None
        } else {
            Some(Endpoint::parse(&settings.url)?)
        };
        if settings.bypass.len() > 4096 {
            return Err(INVALID_RULE.into());
        }
        let mut rules = settings
            .bypass
            .split([',', '\r', '\n'])
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(Rule::parse)
            .collect::<Result<Vec<_>, _>>()?;
        if rules.len() > 128 {
            return Err(INVALID_RULE.into());
        }
        let system = if settings.mode == Mode::System {
            if let Ok(value) = std::env::var("NO_PROXY").or_else(|_| std::env::var("no_proxy")) {
                rules = system_rules(&value);
            }
            Matcher::from_env()
        } else {
            Matcher::builder().build()
        };
        Ok(Self {
            settings,
            manual,
            rules,
            system,
        })
    }

    pub fn settings(&self) -> &Settings {
        &self.settings
    }

    pub fn is_system(&self) -> bool {
        self.settings.mode == Mode::System
    }

    pub fn unavailable(&self) -> bool {
        self.settings.mode == Mode::Manual && self.manual.is_none()
    }

    fn bypass(&self, url: &Url) -> bool {
        let host = address(url.host_str().unwrap_or_default());
        self.settings.mode == Mode::Direct
            || loopback(host)
            || self
                .rules
                .iter()
                .any(|rule| rule.matches(host, url.port_or_known_default()))
    }

    fn endpoint(&self, url: &Url) -> Result<Option<Endpoint>, String> {
        if self.bypass(url) {
            return Ok(None);
        }
        if self.unavailable() {
            return Err(INVALID.into());
        }
        if self.settings.mode == Mode::Manual {
            return Ok(self.manual.as_ref().map(|proxy| Endpoint {
                address: proxy.address.clone(),
                authorization: proxy.authorization.clone(),
            }));
        }
        // Never send the resource path, credentials or query to a system proxy resolver.
        let origin = url.origin().ascii_serialization();
        let uri = origin.parse::<http::Uri>().map_err(|_| INVALID)?;
        if let Some(intercept) = self.system.intercept(&uri) {
            let mut endpoint = Endpoint::parse(&intercept.uri().to_string())?;
            endpoint.authorization = intercept
                .basic_auth()
                .and_then(|v| v.to_str().ok())
                .map(str::to_owned);
            return Ok(Some(endpoint));
        }
        #[cfg(windows)]
        if let Some(proxy) = windows::system_proxy(url) {
            return Endpoint::parse(&proxy).map(Some);
        }
        #[cfg(target_os = "linux")]
        if let Some(proxy) = linux::system_proxy(&origin) {
            return Endpoint::parse(&proxy).map(Some);
        }
        #[cfg(target_os = "android")]
        if let Some(proxy) = android::system_proxy(&origin) {
            return Endpoint::parse(&proxy).map(Some);
        }
        #[cfg(target_vendor = "apple")]
        if let Some(proxy) = apple::system_proxy(&origin) {
            return Endpoint::parse(&proxy).map(Some);
        }
        Ok(None)
    }

    pub fn needs_proxy(&self, url: &Url) -> bool {
        // An unsupported system proxy must fail its request rather than leak it directly.
        !matches!(self.endpoint(url), Ok(None))
    }
}

static ACTIVE: LazyLock<RwLock<Arc<Policy>>> = LazyLock::new(|| {
    RwLock::new(Arc::new(
        Policy::new(Settings::default()).expect("Invalid default proxy"),
    ))
});

pub fn current() -> Arc<Policy> {
    ACTIVE.read().unwrap_or_else(|e| e.into_inner()).clone()
}

pub fn activate(policy: impl Into<Arc<Policy>>) {
    *ACTIVE.write().unwrap_or_else(|e| e.into_inner()) = policy.into();
}

pub fn block() {
    let mut policy = Policy::new(Settings {
        mode: Mode::Direct,
        ..Settings::default()
    })
    .expect("Invalid default proxy");
    policy.settings.mode = Mode::Manual;
    activate(policy);
}

pub fn configure_json(value: &str) -> bool {
    let Some(policy) = serde_json::from_str(value)
        .ok()
        .and_then(|s| Policy::new(s).ok())
    else {
        return false;
    };
    if policy.settings.mode == Mode::Manual && bridge().is_err() {
        return false;
    }
    activate(policy);
    true
}
