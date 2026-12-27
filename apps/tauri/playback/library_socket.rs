//! Host-owned realtime connections use the same proxy, TLS verifier and
//! per-origin certificate decisions as library HTTP.
use super::{LibraryHttp, validate_id};
use base64::{Engine as _, engine::general_purpose::STANDARD};
use futures_util::{SinkExt, StreamExt};
use ring::{
    digest,
    rand::{SecureRandom, SystemRandom},
};
use serde_json::{Value, json};
use std::collections::HashMap;
use std::sync::Mutex;
use tauri::{Manager, Webview, ipc::Channel};
use tokio::sync::{mpsc, oneshot};
use tokio_websockets::{ClientBuilder, Limits, Message, WebSocketStream};

const DISCONNECTED: &str = "The realtime connection is closed";
const HANDSHAKE: &str = "The realtime connection failed";
const LIMIT: usize = 4 * 1024 * 1024;

#[derive(Default)]
pub(super) struct Sockets(Mutex<HashMap<String, Sender>>);

struct Sender {
    messages: mpsc::Sender<String>,
    // Dropping this sender also interrupts a pending handshake or blocked write.
    _stop: oneshot::Sender<()>,
}

struct Lease<'a>(&'a Sockets, &'a str);

impl Drop for Lease<'_> {
    fn drop(&mut self) {
        if let Ok(mut sockets) = self.0.0.lock() {
            sockets.remove(self.1);
        }
    }
}

impl Sockets {
    pub(super) fn disconnect(&self) {
        if let Ok(mut sockets) = self.0.lock() {
            sockets.clear();
        }
    }

    fn send(&self, id: &str, data: String) -> Result<(), String> {
        validate_id(id)?;
        if data.len() > LIMIT {
            return Err("Invalid realtime message".into());
        }
        self.0
            .lock()
            .map_err(|_| DISCONNECTED)?
            .get(id)
            .ok_or(DISCONNECTED)?
            .messages
            .try_send(data)
            .map_err(|_| DISCONNECTED.into())
    }
}

fn accept(key: &str) -> String {
    // RFC 6455 section 4.2.2 defines this challenge with SHA-1.
    let bytes = format!("{key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11");
    STANDARD.encode(digest::digest(
        &digest::SHA1_FOR_LEGACY_USE_ONLY,
        bytes.as_bytes(),
    ))
}

async fn handshake(
    http: &LibraryHttp,
    address: &str,
) -> Result<WebSocketStream<reqwest::Upgraded>, String> {
    let mut url = tauri::Url::parse(address).map_err(|_| HANDSHAKE)?;
    let scheme = match url.scheme() {
        "ws" => "http",
        "wss" => "https",
        _ => return Err(HANDSHAKE.into()),
    };
    url.set_scheme(scheme).map_err(|_| HANDSHAKE)?;
    let url = super::super::network::media_url(url.as_str())?;
    let mut random = [0; 16];
    SystemRandom::new()
        .fill(&mut random)
        .map_err(|_| HANDSHAKE)?;
    let key = STANDARD.encode(random);
    let request = http
        .client()?
        .get(url)
        .version(reqwest::Version::HTTP_11)
        .header("Connection", "Upgrade")
        .header("Upgrade", "websocket")
        .header("Sec-WebSocket-Version", "13")
        .header("Sec-WebSocket-Key", &key);
    let response = http.send(request, false).await?;
    let headers = response.headers();
    let has_token = |name: &str, token: &str| {
        headers
            .get_all(name)
            .iter()
            .filter_map(|v| v.to_str().ok())
            .flat_map(|v| v.split(','))
            .any(|v| v.trim().eq_ignore_ascii_case(token))
    };
    if response.status() != 101
        || !has_token("connection", "upgrade")
        || !has_token("upgrade", "websocket")
        || headers.get_all("sec-websocket-accept").iter().count() != 1
        || headers
            .get("sec-websocket-accept")
            .and_then(|v| v.to_str().ok())
            != Some(accept(&key).as_str())
        || headers.contains_key("sec-websocket-protocol")
        || headers.contains_key("sec-websocket-extensions")
    {
        return Err(HANDSHAKE.into());
    }
    let stream = response.upgrade().await.map_err(|_| HANDSHAKE)?;
    Ok(ClientBuilder::new()
        .limits(Limits::default().max_payload_len(Some(LIMIT)))
        .take_over(stream))
}

async fn session(
    http: &LibraryHttp,
    url: &str,
    channel: &Channel<Value>,
    mut writes: mpsc::Receiver<String>,
) -> Result<u16, String> {
    let mut socket = handshake(http, url).await?;
    channel
        .send(json!({"type": "open"}))
        .map_err(|_| DISCONNECTED)?;
    loop {
        tokio::select! {
            incoming = socket.next() => {
                let frame = incoming.ok_or(DISCONNECTED)?.map_err(|_| DISCONNECTED)?;
                if let Some(text) = frame.as_text() {
                    channel.send(json!({"type": "message", "data": text})).map_err(|_| DISCONNECTED)?;
                } else if let Some((code, _)) = frame.as_close() {
                    // The WebSocket implementation queues the close acknowledgement.
                    let _ = socket.flush().await;
                    return Ok(u16::from(code));
                }
            },
            outgoing = writes.recv() => {
                let data = outgoing.ok_or(DISCONNECTED)?;
                socket.send(Message::text(data)).await.map_err(|_| DISCONNECTED)?;
            }
        }
    }
}

async fn run(
    http: &LibraryHttp,
    id: &str,
    url: &str,
    channel: &Channel<Value>,
) -> Result<u16, String> {
    let (messages, writes) = mpsc::channel(16);
    let (stop, closed) = oneshot::channel();
    {
        let mut sockets = http.sockets.0.lock().map_err(|_| DISCONNECTED)?;
        if sockets.len() >= 64 {
            return Err("Too many realtime connections".into());
        }
        sockets.insert(
            id.to_owned(),
            Sender {
                messages,
                _stop: stop,
            },
        );
    }
    let _lease = Lease(&http.sockets, id);
    tokio::select! {
        biased;
        _ = closed => Ok(1001),
        result = session(http, url, channel, writes) => result,
    }
}

#[tauri::command]
pub(crate) async fn library_socket_open(
    webview: Webview,
    id: String,
    url: String,
    channel: Channel<Value>,
) -> Result<(), String> {
    if webview.label() != "player" {
        return Err("Invalid window".into());
    }
    let http = webview.state::<LibraryHttp>();
    let result = http
        .cancellable(Some(id.clone()), run(&http, &id, &url, &channel))
        .await;
    let code = match result {
        Err(error) if error == "aborted" => 1000,
        result => result?,
    };
    channel
        .send(json!({"type": "close", "code": code}))
        .map_err(|_| DISCONNECTED.into())
}

#[tauri::command]
pub(crate) fn library_socket_send(
    webview: Webview,
    id: String,
    data: String,
) -> Result<(), String> {
    if webview.label() != "player" {
        return Err("Invalid window".into());
    }
    webview.state::<LibraryHttp>().sockets.send(&id, data)
}

#[tauri::command]
pub(crate) fn library_socket_close(webview: Webview, id: String) -> Result<(), String> {
    if webview.label() != "player" {
        return Err("Invalid window".into());
    }
    webview.state::<LibraryHttp>().cancel(id)
}

#[cfg(test)]
#[path = "tests/library_http/socket.rs"]
mod tests;
