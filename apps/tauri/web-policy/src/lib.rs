//! Parse subscriptions on a blocking worker, then publish an immutable engine.
//! Network requests never cross the plugin worker or Tauri IPC boundary.

use adblock::{
    Engine,
    lists::{FilterSet, ParseOptions, parse_filters},
    request::Request,
};
use url::Url;

const LIMIT: usize = 24 * 1024 * 1024;

fn validate(text: &str) -> Result<(), String> {
    if text.len() > LIMIT
        || text.contains('\0')
        || text.trim_start().starts_with('<')
        || text.lines().any(|line| line.len() > 65536)
    {
        return Err("Invalid or oversized subscription".into());
    }
    Ok(())
}

pub struct Network {
    engine: Engine,
    pub count: usize,
}

impl Network {
    pub fn compile(text: String) -> Result<Option<Self>, String> {
        validate(&text)?;
        if text.is_empty() {
            return Ok(None);
        }
        let count = {
            let (network, cosmetic) = parse_filters(text.lines(), false, ParseOptions::default());
            network.len() + cosmetic.len()
        };
        if count == 0 {
            return Err("No usable subscription rules".into());
        }
        let mut set = FilterSet::new(false);
        set.add_filter_list(text, ParseOptions::default());
        Ok(Some(Self {
            engine: Engine::new_with_filter_set(set),
            count,
        }))
    }

    pub fn blocks(&self, url: &str, source: &str, kind: &str, method: &str) -> bool {
        if kind == "document"
            || !(url.starts_with("https://")
                || url.starts_with("http://")
                || url.starts_with("wss://")
                || url.starts_with("ws://"))
        {
            return false;
        }
        Request::new(url, source, kind, method)
            .is_ok_and(|request| self.engine.check_network_request(&request).should_block())
    }

    /// Build CSS using CSSOM selectorText, never by concatenating subscription
    /// text into a stylesheet or treating a filter as executable JavaScript.
    pub fn cosmetics(&self, url: &str) -> Result<String, String> {
        let address = Url::parse(url).map_err(|e| e.to_string())?;
        if !matches!(address.scheme(), "http" | "https") {
            return Ok(String::new());
        }
        let rules = self.engine.url_cosmetic_resources(url);
        let selectors = serde_json::to_string(&rules.hide_selectors).map_err(|e| e.to_string())?;
        let source = serde_json::to_string(&address.origin().ascii_serialization())
            .map_err(|e| e.to_string())?;
        Ok(format!(
            "({})({source},{selectors})",
            include_str!("cosmetics.js").trim()
        ))
    }
}

pub struct ContentRules {
    pub json: String,
    pub count: usize,
}

/// WebKit compiles the declarative representation in its own network process.
/// Reject a nonempty list if no representable rules survive conversion.
pub fn webkit(text: String) -> Result<ContentRules, String> {
    validate(&text)?;
    if text.is_empty() {
        return Ok(ContentRules {
            json: String::new(),
            count: 0,
        });
    }
    let mut set = FilterSet::new(true);
    set.add_filter_list(text, ParseOptions::default());
    let (rules, used) = set
        .into_content_blocking()
        .map_err(|_| "Failed to translate subscription")?;
    if rules.is_empty() || used.is_empty() {
        return Err("No WebKit-compatible rules".into());
    }
    let json = serde_json::to_string(&rules).map_err(|e| e.to_string())?;
    Ok(ContentRules {
        json,
        count: used.len(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    const RULES: &str = "! Fixture\n||ads.example.org^$script,third-party\n@@||ads.example.org/player.js$script\nvideo.example.com##.promoted\n";

    #[test]
    fn checks_resource_context_and_exceptions_in_a_shareable_engine() {
        fn shareable<T: Send + Sync>() {}
        shareable::<Network>();
        let rules = Network::compile(RULES.to_string()).unwrap().unwrap();
        let source = "https://video.example.com/film";
        let ad = "https://ads.example.org/runtime.js";
        assert!(rules.blocks(ad, source, "script", "GET"));
        assert!(!rules.blocks(ad, source, "image", "GET"));
        assert!(!rules.blocks(ad, source, "document", "GET"));
        assert!(!rules.blocks(ad, "https://www.example.org/", "script", "GET"));
        assert!(!rules.blocks("https://ads.example.org/player.js", source, "script", "GET"));
        assert!(rules.cosmetics(source).unwrap().contains(".promoted"));
        assert!(
            !rules
                .cosmetics("https://other.example.com/")
                .unwrap()
                .contains(".promoted")
        );
    }

    #[test]
    fn converts_to_ordered_webkit_rules_and_distinguishes_disable_from_bad_refresh() {
        let data = webkit(RULES.into()).unwrap();
        let rules: Vec<serde_json::Value> = serde_json::from_str(&data.json).unwrap();
        let index = |action: &str| {
            rules
                .iter()
                .position(|r| r["action"]["type"] == action)
                .unwrap()
        };
        assert!(index("block") < index("ignore-previous-rules"));
        assert!(rules.iter().any(|r| r["action"]["selector"] == ".promoted"));
        assert_eq!(webkit(String::new()).unwrap().count, 0);
        assert!(Network::compile(String::new()).unwrap().is_none());
        for text in [
            "<html>service unavailable</html>",
            "! Just a comment",
            "bad\0line",
        ] {
            assert!(Network::compile(text.into()).is_err());
            assert!(webkit(text.into()).is_err());
        }
    }
}
