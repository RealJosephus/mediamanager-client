//! Streaming HTTP for user-approved document scripts. Only the player can
//! issue a request. Child WebViews never get a Tauri command handler.
use base64::{Engine as _, engine::general_purpose::STANDARD};
use reqwest::{
    Client, Method,
    header::{HeaderMap, HeaderName, HeaderValue},
};
use serde::Deserialize;
use serde_json::{Value, json};
use std::{collections::HashMap, sync::Arc, time::Duration};
use tauri::{
    Manager, Webview,
    async_runtime::{self, JoinHandle, Mutex, Receiver, Sender},
};

type Reply = Result<Value, String>;

struct Transfer {
    incoming: Arc<Mutex<Receiver<Reply>>>,
    task: JoinHandle<()>,
}

impl Drop for Transfer {
    fn drop(&mut self) {
        self.task.abort();
    }
}

#[derive(Default)]
pub(crate) struct Transfers(Mutex<HashMap<String, Transfer>>);

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct Request {
    url: String,
    approved_origin: String,
    source: String,
    connect: Vec<String>,
    method: String,
    headers: Vec<(String, String)>,
    body: Option<String>,
    timeout_ms: u64,
}

fn allowed(target: &tauri::Url, source: &tauri::Url, domains: &[String]) -> bool {
    let Some(name) = target.host_str() else {
        return false;
    };
    let host = name.trim_end_matches('.');
    if host.is_empty()
        || matches!(
            host,
            "ipc.localhost" | "tauri.localhost" | "settings-frame.localhost" | "asset.localhost"
        )
    {
        return false;
    }
    domains.iter().any(|entry| match entry.as_str() {
        "*" => true,
        "self" => source.origin() == target.origin(),
        domain => {
            let rule = domain.strip_prefix("*.").unwrap_or(domain);
            !rule.is_empty()
                && (host == rule || host.strip_suffix(rule).is_some_and(|s| s.ends_with('.')))
        }
    })
}

fn build(client: &Client, request: Request) -> Result<reqwest::RequestBuilder, String> {
    let target = super::network::media_url(&request.url)?;
    let source = super::network::media_url(&request.source)?;
    if request.url.len() > 32768
        || target.origin().ascii_serialization() != request.approved_origin
        || !allowed(&target, &source, &request.connect)
    {
        return Err("Script destination not authorized".into());
    }
    let method =
        Method::from_bytes(request.method.as_bytes()).map_err(|_| "Invalid HTTP method")?;
    if !matches!(
        method,
        Method::GET | Method::HEAD | Method::POST | Method::PUT | Method::PATCH | Method::DELETE
    ) || request.headers.len() > 48
        || !(1..=900_000).contains(&request.timeout_ms)
        || request.body.as_ref().is_some_and(|body| {
            body.len() > 2 * 1024 * 1024 || matches!(method, Method::GET | Method::HEAD)
        })
    {
        return Err("Invalid script request".into());
    }
    let mut headers = HeaderMap::new();
    for (name, value) in request.headers {
        let header = HeaderName::from_bytes(name.as_bytes()).map_err(|_| "Invalid HTTP header")?;
        let key = header.as_str();
        if matches!(
            key,
            "host"
                | "content-length"
                | "transfer-encoding"
                | "cookie"
                | "cookie2"
                | "origin"
                | "referer"
                | "connection"
                | "te"
                | "upgrade"
                | "trailer"
                | "accept-encoding"
                | "expect"
        ) || key.starts_with("sec-")
            || key.starts_with("proxy-")
            || key.starts_with("x-forwarded-")
            || value.len() > 16384
            || headers.contains_key(&header)
        {
            return Err("Unsupported script header".into());
        }
        headers.insert(
            header,
            HeaderValue::from_str(&value).map_err(|_| "Invalid header value")?,
        );
    }
    let mut outgoing = client
        .request(method, target)
        .headers(headers)
        .timeout(Duration::from_millis(request.timeout_ms));
    if let Some(body) = request.body {
        outgoing = outgoing.body(body);
    }
    Ok(outgoing)
}

async fn stream(
    webview: &Webview,
    request: reqwest::RequestBuilder,
    tx: &Sender<Reply>,
) -> Result<(), String> {
    // The shared HTTP client has redirect following disabled. A 3xx cannot
    // silently transfer an Authorization header or bypass an origin prompt.
    let mut response = webview
        .state::<super::library_http::LibraryHttp>()
        .send(request, false)
        .await
        .map_err(|_| "Script request failed")?;
    let status = response.status();
    let headers: Vec<_> = response
        .headers()
        .iter()
        .filter(|(name, _)| !matches!(name.as_str(), "set-cookie" | "set-cookie2"))
        .filter_map(|(name, v)| Some((name.as_str(), v.to_str().ok()?)))
        .collect();
    let head = json!({"status":status.as_u16(), "statusText":status.canonical_reason().unwrap_or(""), "headers":headers});
    tx.send(Ok(head)).await.map_err(|_| "Closed")?;
    let mut total = 0usize;
    while let Some(bytes) = response
        .chunk()
        .await
        .map_err(|_| "The script response was interrupted")?
    {
        total = total.saturating_add(bytes.len());
        if total > 64 * 1024 * 1024 {
            return Err("Script response too large".into());
        }
        for chunk in bytes.chunks(48 * 1024) {
            tx.send(Ok(json!({"data":STANDARD.encode(chunk)})))
                .await
                .map_err(|_| "Closed")?;
        }
    }
    let _ = tx.send(Ok(json!({"done":true}))).await;
    Ok(())
}

#[tauri::command]
pub(crate) async fn web_script_http(
    webview: Webview,
    id: String,
    operation: String,
    request: Option<Request>,
) -> Reply {
    if webview.label() != "player" || id.len() != 32 || !id.bytes().all(|c| c.is_ascii_hexdigit()) {
        return Err("Invalid script transfer".into());
    }
    let state = webview.state::<Transfers>();
    let mut transfers = state.0.lock().await;
    match operation.as_str() {
        "open" => {
            if transfers.len() >= 16 || transfers.contains_key(&id) {
                return Err("Too many script transfers".into());
            }
            let http = webview.state::<super::library_http::LibraryHttp>();
            let outgoing = build(http.client()?, request.ok_or("Missing request")?)?;
            // One outstanding chunk. Leave the registry unlocked while the
            // consumer waits so a navigation can abort a stalled SSE read.
            let (tx, rx) = async_runtime::channel(1);
            let view = webview.clone();
            let task = async_runtime::spawn(async move {
                if let Err(e) = stream(&view, outgoing, &tx).await {
                    let _ = tx.send(Err(e)).await;
                }
            });
            transfers.insert(
                id,
                Transfer {
                    incoming: Arc::new(Mutex::new(rx)),
                    task,
                },
            );
            Ok(Value::Null)
        }
        "read" => {
            let rx = transfers
                .get(&id)
                .ok_or("Unknown transfer")?
                .incoming
                .clone();
            drop(transfers);
            rx.lock().await.recv().await.ok_or("Closed transfer")?
        }
        "close" => {
            transfers.remove(&id);
            Ok(Value::Null)
        }
        _ => Err("Invalid transfer operation".into()),
    }
}

pub(crate) async fn reset(webview: &Webview) {
    webview.state::<Transfers>().0.lock().await.clear();
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn checks_the_full_destination_and_separates_origins() {
        let page = tauri::Url::parse("https://media.example/start").unwrap();
        let permits =
            |url, domain: &str| allowed(&tauri::Url::parse(url).unwrap(), &page, &[domain.into()]);
        assert!(permits("https://media.example/feed", "self"));
        assert!(!permits("https://media.example:8443/feed", "self"));
        assert!(permits("https://api.media.example/", "media.example"));
        assert!(!permits("https://notmedia.example/", "*.media.example"));
        assert!(!permits("https://media.example.other/", "media.example"));
        assert!(!permits("https://ipc.localhost./", "*"));
    }
}
