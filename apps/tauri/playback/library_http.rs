use base64::{Engine as _, engine::general_purpose::STANDARD};
use reqwest::{
    Client, Method,
    header::{HeaderName, HeaderValue, LOCATION},
};
use serde::{Deserialize, Serialize};
use std::{
    collections::{HashMap, VecDeque},
    future::poll_fn,
    pin::pin,
    sync::{Arc, Mutex, OnceLock},
    task::Poll,
    time::{Duration, Instant},
};
use tauri::{Manager, Runtime, Webview};
use tokio::sync::oneshot;

#[path = "certificate.rs"]
mod certificate;
#[path = "library_assets.rs"]
pub(crate) mod library_assets;
#[path = "library_socket.rs"]
pub(crate) mod library_socket;
#[path = "proxy_settings.rs"]
pub(crate) mod proxy_settings;

#[cfg(test)]
#[path = "tests/library_http/cancellation.rs"]
mod cancellation;

const MAX_REPLY: usize = 32 * 1024 * 1024;
const MAX_BODY: usize = 1024 * 1024;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct LibraryHttpRequest {
    plugin_id: String,
    base: String,
    url: String,
    method: String,
    headers: Vec<(String, String)>,
    session_cookies: Option<std::collections::BTreeMap<String, String>>,
    body: Option<String>,
    binary: Option<String>,
    follow: bool,
    timeout_ms: Option<u64>,
}

#[derive(Serialize)]
pub struct LibraryHttpReply {
    status: u16,
    headers: Vec<(&'static str, String)>,
    body: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    binary: Option<String>,
    redirected: bool,
}

#[derive(Default)]
pub struct LibraryHttp {
    clients: Clients,
    assets: library_assets::Streams,
    sockets: library_socket::Sockets,
    exceptions: certificate::Exceptions,
    requests: Mutex<Requests>,
}

#[derive(Default)]
struct Requests {
    active: HashMap<String, Option<oneshot::Sender<()>>>,
    // A synchronous cancel command can run before the asynchronous IPC
    // handler is first polled. Retain only recent, unmatched UUIDs.
    early: VecDeque<(String, Instant)>,
    anonymous: u64,
    closed: bool,
}

fn validate_id(id: &str) -> Result<(), String> {
    if id.len() != 36
        || !id.bytes().enumerate().all(|(index, byte)| match index {
            8 | 13 | 18 | 23 => byte == b'-',
            _ => byte.is_ascii_hexdigit(),
        })
    {
        return Err("Invalid library request ID".into());
    }
    Ok(())
}

struct Registration<'a> {
    requests: &'a Mutex<Requests>,
    id: String,
    cancelled: oneshot::Receiver<()>,
}

impl Drop for Registration<'_> {
    fn drop(&mut self) {
        if let Ok(mut requests) = self.requests.lock() {
            requests.active.remove(&self.id);
        }
    }
}

impl LibraryHttp {
    fn register(&self, id: Option<String>) -> Result<Registration<'_>, String> {
        let mut requests = self.requests.lock().map_err(|_| "Unavailable")?;
        if requests.closed {
            return Err("aborted".into());
        }
        let id = if let Some(id) = id {
            validate_id(&id)?;
            if requests.active.contains_key(&id) {
                return Err("Duplicate library request ID".into());
            }
            if let Some(index) = requests.early.iter().position(|(key, _)| key == &id) {
                requests.early.remove(index);
                return Err("aborted".into());
            }
            id
        } else {
            // Older callers have no cancellation ID. Still release their
            // transports when the player window is destroyed.
            requests.anonymous += 1;
            requests.anonymous.to_string()
        };
        let (sender, cancelled) = oneshot::channel();
        requests.active.insert(id.clone(), Some(sender));
        Ok(Registration {
            requests: &self.requests,
            id,
            cancelled,
        })
    }

    fn cancel(&self, id: String) -> Result<(), String> {
        validate_id(&id)?;
        let mut requests = self.requests.lock().map_err(|_| "Unavailable")?;
        if requests.closed {
            return Ok(());
        }
        if let Some(slot) = requests.active.get_mut(&id) {
            // Keep the ID reserved until the owning future has dropped.
            if let Some(cancel) = slot.take() {
                let _ = cancel.send(());
            }
        } else {
            // A cancellation can also race with a completed response. Bound
            // these records without retaining any URL or request data.
            while requests.early.len() >= 512
                || requests
                    .early
                    .front()
                    .is_some_and(|(_, at)| at.elapsed() >= Duration::from_secs(30))
            {
                requests.early.pop_front();
            }
            if !requests.early.iter().any(|(key, _)| key == &id) {
                requests.early.push_back((id, Instant::now()));
            }
        }
        Ok(())
    }

    fn close(&self) {
        if let Ok(mut requests) = self.requests.lock() {
            requests.closed = true;
            requests.early.clear();
            // Dropping the senders wakes every waiter, including requests
            // currently waiting for a shared certificate decision.
            requests.active.clear();
        }
    }

    async fn cancellable<T>(
        &self,
        id: Option<String>,
        operation: impl Future<Output = Result<T, String>>,
    ) -> Result<T, String> {
        let mut registration = self.register(id)?;
        let mut operation = pin!(operation);
        // Poll cancellation first. Dropping this scoped future drops reqwest's
        // connection attempt, response body or prompt waiter directly.
        poll_fn(|cx| {
            if std::pin::Pin::new(&mut registration.cancelled)
                .poll(cx)
                .is_ready()
            {
                return Poll::Ready(Err("aborted".into()));
            }
            operation.as_mut().poll(cx)
        })
        .await
    }
}

pub(crate) fn window_event(window: &tauri::Window, event: &tauri::WindowEvent) {
    if window.label() == "player" && matches!(event, tauri::WindowEvent::Destroyed) {
        window.state::<LibraryHttp>().close();
    }
}

#[tauri::command]
pub(crate) async fn get_web_proxy_support(webview: Webview) -> Result<bool, String> {
    if webview.label() != "player" {
        return Err("Invalid window".into());
    }
    #[cfg(target_os = "android")]
    {
        let response = crate::call(webview, "webProxySupport", serde_json::json!({})).await?;
        Ok(response["supported"].as_bool().unwrap_or(false))
    }
    #[cfg(any(target_os = "macos", target_os = "ios"))]
    {
        unsafe extern "C" {
            fn mm_web_proxy_supported() -> bool;
        }
        Ok(unsafe { mm_web_proxy_supported() })
    }
    #[cfg(any(windows, target_os = "linux"))]
    {
        Ok(true)
    }
}

#[tauri::command]
pub(crate) fn cancel_library_http(webview: Webview, id: String) -> Result<(), String> {
    if webview.label() != "player" {
        return Err("Invalid window".into());
    }
    webview.state::<LibraryHttp>().cancel(id)
}

#[tauri::command]
pub(crate) fn certificate_prompts(
    webview: Webview,
    channel: tauri::ipc::Channel<serde_json::Value>,
) -> Result<(), String> {
    if webview.label() != "player" {
        return Err("Invalid window".into());
    }
    webview.state::<LibraryHttp>().exceptions.register(channel)
}

#[tauri::command]
pub(crate) fn certificate_decision(
    webview: Webview,
    id: String,
    allow: bool,
) -> Result<(), String> {
    if webview.label() != "player" {
        return Err("Invalid window".into());
    }
    webview.state::<LibraryHttp>().exceptions.answer(&id, allow)
}

impl LibraryHttp {
    pub(crate) fn client(&self) -> Result<&Client, String> {
        self.clients.get(false)
    }

    pub(crate) fn download_client(&self) -> Result<&Client, String> {
        self.clients.get(true)
    }

    pub(crate) async fn send(
        &self,
        builder: reqwest::RequestBuilder,
        streaming: bool,
    ) -> Result<reqwest::Response, String> {
        let request = builder.build().map_err(|_| "Invalid HTTP request")?;
        let url = request.url();
        let origin = url.origin().ascii_serialization();
        let approved = self.exceptions.clients(&origin);
        let clients = approved.as_deref().unwrap_or(&self.clients);
        let attempt = request.try_clone().ok_or("Request cannot be repeated")?;
        match clients.for_url(streaming, url)?.execute(attempt).await {
            Ok(response) => Ok(response),
            Err(error) => {
                // Retry only a rejected TLS handshake, before HTTP headers or body could be sent.
                let clients = self.exceptions.review(url, &error).await?;
                clients
                    .for_url(streaming, url)?
                    .execute(request)
                    .await
                    .map_err(|_| "The request failed".into())
            }
        }
    }
}

#[derive(Default)]
struct Clients {
    allowed: Option<certificate::Denial>,
    cached: [OnceLock<Result<Client, String>>; 2],
    routed: [Mutex<Option<RoutedClient>>; 2],
}

struct RoutedClient {
    policy: std::sync::Weak<mediamanager_outbound::Policy>,
    client: Client,
}

impl Clients {
    fn get(&self, streaming: bool) -> Result<&Client, String> {
        self.cached[usize::from(streaming)]
            .get_or_init(|| self.build(streaming, false))
            .as_ref()
            .map_err(Clone::clone)
    }

    fn for_url(&self, streaming: bool, url: &tauri::Url) -> Result<Client, String> {
        let policy = mediamanager_outbound::current();
        if !policy.needs_proxy(url) {
            return self.get(streaming).cloned();
        }
        // Keep CONNECT pools separate from direct pools, and never reuse a
        // tunnel after a profile change, including a change of credentials.
        let mut cached = self.routed[usize::from(streaming)]
            .lock()
            .map_err(|_| "Unavailable")?;
        let key = Arc::downgrade(&policy);
        if let Some(entry) = cached.as_ref()
            && entry.policy.ptr_eq(&key)
        {
            return Ok(entry.client.clone());
        }
        let client = self.build(streaming, true)?;
        *cached = Some(RoutedClient {
            policy: key,
            client: client.clone(),
        });
        Ok(client)
    }

    fn build(&self, streaming: bool, routed: bool) -> Result<Client, String> {
        static ROOTS: OnceLock<Arc<rustls::RootCertStore>> = OnceLock::new();
        let roots = ROOTS.get_or_init(|| {
            let mut roots = rustls::RootCertStore::empty();
            roots.extend(webpki_roots::TLS_SERVER_ROOTS.iter().cloned());
            roots.add_parsable_certificates(rustls_native_certs::load_native_certs().certs);
            Arc::new(roots)
        });
        let verifier = certificate::Verifier::new(roots.clone(), self.allowed.clone())?;
        let tls = rustls::ClientConfig::builder()
            .dangerous()
            .with_custom_certificate_verifier(Arc::new(verifier))
            .with_no_client_auth();
        let mut builder = Client::builder().no_proxy();
        if routed {
            let relay = reqwest::Proxy::all(mediamanager_outbound::bridge()?)
                .map_err(|_| "Cannot configure the native proxy")?;
            builder = builder.proxy(relay);
        }
        let builder = builder
            .tls_backend_preconfigured(tls)
            .redirect(reqwest::redirect::Policy::none())
            .connect_timeout(Duration::from_secs(8));
        // Long downloads have a per-read timeout, not a deadline for the entire film.
        let builder = if streaming {
            builder.read_timeout(Duration::from_secs(30))
        } else {
            builder.timeout(Duration::from_secs(20))
        };
        builder
            .build()
            .map_err(|_| "Cannot initialize the library HTTP client".to_owned())
    }
}

impl LibraryHttp {
    pub async fn execute<R: Runtime>(
        webview: Webview<R>,
        id: Option<String>,
        request: LibraryHttpRequest,
    ) -> Result<LibraryHttpReply, String> {
        if webview.label() != "player" {
            return Err("The library transport requires the player window".into());
        }
        let transport = webview.state::<Self>();
        transport.cancellable(id, transport.request(request)).await
    }

    async fn request(&self, request: LibraryHttpRequest) -> Result<LibraryHttpReply, String> {
        let base = super::network::media_url(&request.base)?;
        let mut url = super::network::media_url(&request.url)?;
        let policy = mediamanager_plugin_policy::authorize(&request.plugin_id, &base, &url)
            .ok_or("The request is outside the connected source")?;
        let method =
            Method::from_bytes(request.method.as_bytes()).map_err(|_| "Invalid request method")?;
        if !matches!(
            method,
            Method::GET
                | Method::HEAD
                | Method::POST
                | Method::PUT
                | Method::DELETE
                | Method::PATCH
        ) || request.headers.len() > 42
            || request
                .timeout_ms
                .is_some_and(|timeout| !(1..=900_000).contains(&timeout))
        {
            return Err("Invalid library request".into());
        }
        let body = match (request.body, request.binary) {
            (None, None) => None,
            _ if method == Method::GET || method == Method::HEAD => {
                return Err("Invalid request body".into());
            }
            (Some(text), None) if text.len() <= MAX_BODY => Some(text.into_bytes()),
            (None, Some(binary)) if binary.len() <= MAX_BODY.div_ceil(3) * 4 => {
                let bytes = STANDARD
                    .decode(binary)
                    .map_err(|_| "Invalid binary request body")?;
                if bytes.len() > MAX_BODY {
                    return Err("The request is too large".into());
                }
                Some(bytes)
            }
            _ => return Err("Invalid request body".into()),
        };
        let mut headers = reqwest::header::HeaderMap::new();
        for (name, value) in request.headers {
            let header =
                HeaderName::from_bytes(name.as_bytes()).map_err(|_| "Invalid request header")?;
            if !policy.allows_request(header.as_str()) || headers.contains_key(&header) {
                return Err("Unsupported library request header".into());
            }
            headers.insert(
                header,
                HeaderValue::from_str(&value).map_err(|_| "Invalid request header value")?,
            );
        }
        if let Some(pairs) = request.session_cookies {
            if request.follow {
                return Err("Session redirects are not allowed".into());
            }
            let value = policy
                .session_header(&url, &pairs)
                .ok_or("Invalid source session")?;
            let mut field = HeaderValue::from_str(&value).map_err(|_| "Invalid source session")?;
            field.set_sensitive(true);
            headers.insert(reqwest::header::COOKIE, field);
        }
        if request.follow
            && !(method == Method::HEAD && headers.is_empty()
                || method == Method::GET
                    && policy.allows_delivery(
                        &url,
                        &headers.keys().map(HeaderName::as_str).collect::<Vec<_>>(),
                    ))
        {
            return Err("Redirects are not permitted for this request".into());
        }
        // The build-time policy owns the identity. Never accept it over IPC or forward it on redirect.
        if let Some(agent) = policy.api_user_agent() {
            headers.insert(reqwest::header::USER_AGENT, HeaderValue::from_static(agent));
        }
        let client = self.client()?;
        for hop in 0..=4 {
            let mut outbound = client
                .request(method.clone(), url.clone())
                .headers(headers.clone());
            if let Some(timeout) = request.timeout_ms {
                outbound = outbound.timeout(Duration::from_millis(timeout));
            }
            if let Some(ref body) = body {
                outbound = outbound.body(body.clone());
            }
            let mut response = self
                .send(outbound, false)
                .await
                .map_err(|_| "The source request failed")?;
            if matches!(response.status().as_u16(), 301 | 302 | 303 | 307 | 308) {
                if !request.follow || hop == 4 {
                    return Err("The source returned an unexpected redirect".into());
                }
                let target = response
                    .headers()
                    .get(LOCATION)
                    .and_then(|value| value.to_str().ok())
                    .ok_or("Missing redirect address")?;
                let next = url.join(target).map_err(|_| "Invalid redirect address")?;
                if url.scheme() == "https" && next.scheme() == "http" {
                    return Err("The source redirect requires an insecure connection".into());
                }
                headers.clear();
                url = super::network::media_url(next.as_str())?;
                continue;
            }
            let status = response.status().as_u16();
            let headers = policy
                .response_headers()
                .filter_map(|name| {
                    Some((
                        name,
                        response.headers().get(name)?.to_str().ok()?.to_owned(),
                    ))
                })
                .collect();
            let (body, binary) = if method == Method::HEAD || matches!(status, 204 | 205 | 304) {
                (None, None)
            } else {
                let mut bytes = Vec::new();
                while let Some(chunk) = response
                    .chunk()
                    .await
                    .map_err(|_| "The source response was interrupted")?
                {
                    if bytes.len() + chunk.len() > MAX_REPLY {
                        return Err("The source response is too large".into());
                    }
                    bytes.extend_from_slice(&chunk);
                }
                match String::from_utf8(bytes) {
                    Ok(text) => (Some(text), None),
                    Err(error) => (None, Some(STANDARD.encode(error.as_bytes()))),
                }
            };
            return Ok(LibraryHttpReply {
                status,
                headers,
                body,
                binary,
                redirected: hop > 0,
            });
        }
        Err("The source returned too many redirects".into())
    }
}
