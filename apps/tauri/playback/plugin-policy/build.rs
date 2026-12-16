use serde_json::Value;
use std::{collections::BTreeMap, env, fmt::Write, fs, path::PathBuf};

fn fields<'a>(manifest: &'a Value, key: &str) -> Vec<&'a str> {
    manifest.get(key).map_or_else(Vec::new, |values| {
        values
            .as_array()
            .expect("manifest string array")
            .iter()
            .map(|field| field.as_str().expect("manifest string"))
            .collect()
    })
}

fn main() {
    // Read the same packages as the WebView loader. The IPC caller supplies an
    // identity and connection base only, never the list of trusted headers.
    let plugins = PathBuf::from("../../../../packages/plugins");
    println!("cargo:rerun-if-changed={}", plugins.display());
    let mut entries = BTreeMap::new();
    for dir in fs::read_dir(plugins).unwrap() {
        let dir = dir.unwrap();
        if !dir.file_type().unwrap().is_dir() {
            continue;
        }
        let file = dir.path().join("manifest.json");
        if !file.is_file() {
            continue;
        }
        let manifest: Value = serde_json::from_slice(&fs::read(file).unwrap()).unwrap();
        if !manifest["entry"].is_string() {
            continue;
        }
        let id = manifest["id"]
            .as_str()
            .expect("missing plugin ID")
            .to_owned();
        assert!(
            entries.insert(id, manifest).is_none(),
            "duplicate plugin ID"
        );
    }
    let mut code = String::from("&[\n");
    let mut adapters = String::from("&[\n");
    for (id, manifest) in entries {
        if manifest["slot"] == "workspace" {
            for rule in manifest["webMatches"].as_array().into_iter().flatten() {
                let media = fields(rule, "mediaHosts");
                if media.is_empty() || !rule["playerAdapter"].is_string() {
                    continue;
                }
                for pattern in fields(rule, "matches") {
                    let Some((host, _)) = pattern
                        .strip_prefix("https://")
                        .and_then(|s| s.split_once('/'))
                    else {
                        continue;
                    };
                    writeln!(adapters, "({host:?}, &{media:?}),").unwrap();
                }
            }
        }
        let origins = fields(&manifest, "networkOrigins");
        let mut delivery = String::new();
        if let Some(rules) = manifest.get("deliveryRedirects") {
            for rule in rules.as_array().expect("delivery rules") {
                let prefix = rule["prefix"].as_str().expect("delivery prefix");
                let headers = fields(rule, "headers");
                write!(delivery, "({prefix:?}, &{headers:?}),").unwrap();
            }
        }
        let request = fields(&manifest, "requestHeaders");
        let response = fields(&manifest, "responseHeaders");
        let raw = fields(&manifest, "requiredHostCapabilities").contains(&"rawHttpHeaders");
        let agent = manifest
            .get("nativeApiUserAgent")
            .map(|value| {
                let ua = value.as_str().expect("native API agent");
                assert!(manifest["slot"] == "source" && !request.contains(&"user-agent"));
                assert!(
                    ua.len() <= 200
                        && ua.trim() == ua
                        && ua.as_bytes().first().is_some_and(u8::is_ascii_alphanumeric)
                        && ua
                            .bytes()
                            .all(|c| c.is_ascii_alphanumeric() || b" ._(),;/-".contains(&c))
                );
                format!("Some({ua:?})")
            })
            .unwrap_or_else(|| "None".to_owned());
        let session = if raw && manifest["slot"] == "source" {
            manifest.get("sessionCookies").map(|rule| {
                let origin = rule["origin"].as_str().expect("cookie origin");
                let names = fields(rule, "names");
                assert!(origins.contains(&origin) && origin.starts_with("https://"));
                format!("Some(({origin:?}, &{names:?}))")
            })
        } else {
            None
        }
        .unwrap_or_else(|| "None".to_owned());
        let offline = manifest["slot"] == "source"
            && fields(&manifest, "sourceCapabilities").contains(&"offlineDownload");
        let sidecar = manifest["slot"] == "source"
            && fields(&manifest, "requiredHostCapabilities").contains(&"sidecarProcess")
            && fields(&manifest, "sourceCapabilities")
                .iter()
                .any(|name| matches!(*name, "streamExtractor" | "urlResolver"));
        writeln!(code, "Policy {{ id: {id:?}, offline: {offline}, sidecar: {sidecar}, origins: &{origins:?}, delivery: &[{delivery}], request: &{request:?}, response: &{response:?}, raw: {raw}, api_agent: {agent}, session: {session} }},").unwrap();
    }
    code.push(']');
    let out = PathBuf::from(env::var_os("OUT_DIR").unwrap());
    fs::write(out.join("network.rs"), code).unwrap();
    adapters.push(']');
    fs::write(out.join("adapters.rs"), adapters).unwrap();
}
