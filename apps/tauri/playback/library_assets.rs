//! Only the trusted player may read a passive image or a book. No cookies,
//! custom request headers or provider-supplied method cross this boundary.
use super::LibraryHttp;
use reqwest::header::{ACCEPT, ACCEPT_ENCODING, LOCATION, RANGE};
use serde::Serialize;
use std::{collections::HashMap, sync::Mutex, time::Duration};
use tauri::{Manager, Webview};
use tokio::sync::{mpsc, oneshot};

const BLOCK: usize = 256 * 1024;
const INVALID: &str = "Invalid library asset";
const CLOSED: &str = "Library asset unavailable";
type Pull = oneshot::Sender<Vec<u8>>;

#[derive(Default)]
pub(super) struct Streams(Mutex<HashMap<String, mpsc::Sender<Pull>>>);

#[derive(Serialize)]
pub(crate) struct Metadata {
    status: u16,
    headers: Vec<(&'static str, String)>,
}

struct Lease<'a>(&'a Streams, &'a str);
impl Drop for Lease<'_> {
    fn drop(&mut self) {
        if let Ok(mut active) = self.0.0.lock() {
            active.remove(self.1);
        }
    }
}

fn valid_range(value: &str) -> bool {
    let Some((start, end)) = value.strip_prefix("bytes=").and_then(|s| s.split_once('-')) else {
        return false;
    };
    let number = |s: &str| s.bytes().all(|b| b.is_ascii_digit()) && s.parse::<u64>().is_ok();
    match (start.is_empty(), end.is_empty()) {
        (true, _) => number(end) && end.parse::<u64>().is_ok_and(|n| n > 0),
        (_, true) => number(start),
        _ => number(start) && number(end) && start.parse::<u64>().ok() <= end.parse::<u64>().ok(),
    }
}

async fn open(
    http: &LibraryHttp,
    source: &str,
    image: bool,
    range: Option<&str>,
) -> Result<reqwest::Response, String> {
    if source.len() > 64 * 1024 || range.is_some_and(|s| image || !valid_range(s)) {
        return Err(INVALID.into());
    }
    let mut url = super::super::network::media_url(source)?;
    for _ in 0..=5 {
        let mut builder = http
            .download_client()?
            .get(url.clone())
            .header(ACCEPT_ENCODING, "identity");
        if image {
            builder = builder.header(ACCEPT, "image/avif,image/webp,image/*,*/*;q=0.8");
        }
        if let Some(value) = range {
            builder = builder.header(RANGE, value);
        }
        let response = http.send(builder, true).await?;
        if !response.status().is_redirection() {
            if image && !response.status().is_success() {
                return Err(CLOSED.into());
            }
            return Ok(response);
        }
        // A book grant is for a single endpoint. Re-evaluate the proxy
        // and certificate policy on each allowed artwork redirect.
        if !image {
            return Err(INVALID.into());
        }
        let location = response
            .headers()
            .get(LOCATION)
            .and_then(|v| v.to_str().ok())
            .ok_or(INVALID)?;
        let next = url.join(location).map_err(|_| INVALID)?;
        if url.scheme() == "https" && next.scheme() == "http" {
            return Err(INVALID.into());
        }
        url = super::super::network::media_url(next.as_str())?;
    }
    Err(INVALID.into())
}

fn asset_headers(
    source: &reqwest::header::HeaderMap,
) -> Result<Vec<(&'static str, String)>, String> {
    let mut headers = Vec::new();
    for name in [
        "content-type",
        "content-length",
        "content-range",
        "accept-ranges",
        "last-modified",
        "etag",
        "content-encoding",
    ] {
        // HeaderMap::get would discard a second validator. Preserve the
        // original header octets in the Fetch ByteString passed over IPC.
        for (index, field) in source.get_all(name).iter().enumerate() {
            if name != "accept-ranges" && index > 0 {
                return Err(INVALID.into());
            }
            headers.push((
                name,
                field.as_bytes().iter().copied().map(char::from).collect(),
            ));
        }
    }
    Ok(headers)
}

// Bound pending IPC to one block at a time, even if a large PDF endpoint
// ignores Range. Cancelling an initial length probe drops the HTTP body.
async fn serve(
    http: &LibraryHttp,
    id: &str,
    mut response: reqwest::Response,
    ready: oneshot::Sender<Result<Metadata, String>>,
) -> Result<(), String> {
    let headers = match asset_headers(response.headers()) {
        Ok(headers) => headers,
        Err(error) => {
            let _ = ready.send(Err(error.clone()));
            return Err(error);
        }
    };
    let (sender, mut reader) = mpsc::channel::<Pull>(1);
    http.assets
        .0
        .lock()
        .map_err(|_| CLOSED)?
        .insert(id.to_owned(), sender);
    let _lease = Lease(&http.assets, id);
    ready
        .send(Ok(Metadata {
            status: response.status().as_u16(),
            headers,
        }))
        .map_err(|_| CLOSED)?;
    let mut pending = Vec::new();
    let mut eof = false;
    while let Ok(Some(reply)) = tokio::time::timeout(Duration::from_secs(60), reader.recv()).await {
        while pending.len() < BLOCK && !eof {
            match response.chunk().await.map_err(|_| CLOSED)? {
                Some(bytes) => pending.extend_from_slice(&bytes),
                None => eof = true,
            }
        }
        let rest = pending.split_off(pending.len().min(BLOCK));
        let done = pending.is_empty();
        if reply.send(pending).is_err() || done {
            break;
        }
        pending = rest;
    }
    Ok(())
}

#[tauri::command]
pub(crate) async fn library_asset_open(
    webview: Webview,
    id: String,
    url: String,
    image: bool,
    range: Option<String>,
) -> Result<Metadata, String> {
    if webview.label() != "player" {
        return Err(INVALID.into());
    }
    let (ready, opened) = oneshot::channel();
    tauri::async_runtime::spawn(async move {
        let http = webview.state::<LibraryHttp>();
        let task = async {
            let response = open(&http, &url, image, range.as_deref()).await?;
            serve(&http, &id, response, ready).await
        };
        let _ = http.cancellable(Some(id.clone()), task).await;
    });
    opened.await.map_err(|_| CLOSED.to_owned())?
}

#[tauri::command]
pub(crate) async fn library_asset_read(
    webview: Webview,
    id: String,
) -> Result<tauri::ipc::Response, String> {
    if webview.label() != "player" {
        return Err(INVALID.into());
    }
    let http = webview.state::<LibraryHttp>();
    let (send, receive) = oneshot::channel();
    let sender = http
        .assets
        .0
        .lock()
        .map_err(|_| CLOSED)?
        .get(&id)
        .cloned()
        .ok_or(CLOSED)?;
    sender.try_send(send).map_err(|_| CLOSED)?;
    Ok(tauri::ipc::Response::new(
        receive.await.map_err(|_| CLOSED)?,
    ))
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::{
        io::{AsyncReadExt, AsyncWriteExt},
        net::TcpListener,
    };

    #[tokio::test]
    async fn assets_use_bounded_reads_and_the_original_range_without_sending_cookies() {
        tokio::time::timeout(Duration::from_secs(15), async {
            let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
            let url = format!("http://{}/book", listener.local_addr().unwrap());
            let server = tokio::spawn(async move {
                for step in 0..3 {
                    let (mut socket, _) = listener.accept().await.unwrap();
                    let mut request = Vec::new();
                    while !request.ends_with(b"\r\n\r\n") {
                        assert!(request.len() < 16384);
                        request.push(socket.read_u8().await.unwrap());
                    }
                    let request = String::from_utf8(request).unwrap().to_ascii_lowercase();
                    assert!(!request.contains("cookie:") && !request.contains("authorization:"));
                    if step == 0 {
                        assert!(request.contains("\r\nrange: bytes=1-\r\n"));
                        let header = format!("HTTP/1.1 206 Partial Content\r\nContent-Range: bytes 1-{}/{}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                            BLOCK + 5, BLOCK + 6, BLOCK + 5);
                        socket.write_all(header.as_bytes()).await.unwrap();
                        socket.write_all(&vec![23; BLOCK + 5]).await.unwrap();
                    } else if step == 1 {
                        assert!(request.contains("\r\naccept: image/"));
                        socket.write_all(b"HTTP/1.1 302 Found\r\nSet-Cookie: x=secret\r\nLocation: /preview\r\nContent-Length: 0\r\nConnection: close\r\n\r\n").await.unwrap();
                    } else {
                        assert!(request.starts_with("get /preview "));
                        socket.write_all(b"HTTP/1.1 200 OK\r\nContent-Type: image/png\r\nContent-Length: 3\r\nConnection: close\r\n\r\npng").await.unwrap();
                    }
                }
            });
            let http = LibraryHttp::default();
            let response = open(&http, &url, false, Some("bytes=1-")).await.unwrap();
            let (send, ready) = oneshot::channel();
            let (result, ()) = tokio::join!(serve(&http, "test", response, send), async {
                let info = ready.await.unwrap().unwrap();
                assert_eq!(info.status, 206);
                assert!(info.headers.iter().any(|(name, _)| *name == "content-range"));
                let reader = http.assets.0.lock().unwrap()["test"].clone();
                for size in [BLOCK, 5, 0] {
                    let (tx, rx) = oneshot::channel();
                    reader.send(tx).await.unwrap();
                    assert_eq!(rx.await.unwrap(), vec![23; size]);
                }
            });
            result.unwrap();
            assert!(http.assets.0.lock().unwrap().is_empty());
            let image = open(&http, &url, true, None).await.unwrap();
            assert_eq!(image.bytes().await.unwrap().as_ref(), b"png");
            server.await.unwrap();
        }).await.unwrap();
    }

    #[test]
    fn asset_metadata_cannot_silently_drop_a_second_validator_or_extent() {
        use reqwest::header::{HeaderMap, HeaderValue};
        for name in [
            "content-type",
            "content-length",
            "content-range",
            "last-modified",
            "etag",
            "content-encoding",
        ] {
            let mut fields = HeaderMap::new();
            fields.append(name, HeaderValue::from_static("first"));
            fields.append(name, HeaderValue::from_static("second"));
            assert!(asset_headers(&fields).is_err(), "{name}");
        }
        let mut fields = HeaderMap::new();
        fields.insert("etag", HeaderValue::from_bytes(b"\"a,\xf1\"").unwrap());
        fields.append("accept-ranges", HeaderValue::from_static("bytes"));
        fields.append("accept-ranges", HeaderValue::from_static("other"));
        let headers = asset_headers(&fields).unwrap();
        assert_eq!(headers.len(), 3);
        assert!(headers.contains(&("etag", "\"a,\u{f1}\"".to_owned())));
    }

    #[test]
    fn restrict_ranges_to_single_byte_intervals() {
        for good in [
            "bytes=0-",
            "bytes=-1",
            "bytes=3-4",
            "bytes=0-0",
            "bytes=4294967296-",
        ] {
            assert!(valid_range(good));
        }
        for bad in [
            "",
            "bytes=-",
            "bytes=-0",
            "bytes=2-1",
            "bytes=0-1,5-",
            "bytes=+1-",
            "bytes=1-3\r\nX: y",
        ] {
            assert!(!valid_range(bad));
        }
    }
}
