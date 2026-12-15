use base64::{Engine as _, engine::general_purpose::STANDARD};
use reqwest::{
    Client, Method,
    header::{HeaderName, HeaderValue, LOCATION},
};
use serde::{Deserialize, Serialize};
use std::{
    sync::{Arc, OnceLock},
    time::Duration,
};
use tauri::{Manager, Runtime, Webview};

#[path = "certificate.rs"]
mod certificate;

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
    exceptions: certificate::Exceptions,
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
        match clients.get(streaming)?.execute(attempt).await {
            Ok(response) => Ok(response),
            Err(error) => {
                // Retry only a rejected TLS handshake, before HTTP headers or body could be sent.
                let clients = self.exceptions.review(url, &error).await?;
                clients
                    .get(streaming)?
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
}

impl Clients {
    fn get(&self, streaming: bool) -> Result<&Client, String> {
        self.cached[usize::from(streaming)]
            .get_or_init(|| {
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
                let builder = Client::builder()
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
            })
            .as_ref()
            .map_err(Clone::clone)
    }
}

impl LibraryHttp {
    pub async fn execute<R: Runtime>(
        webview: Webview<R>,
        request: LibraryHttpRequest,
    ) -> Result<LibraryHttpReply, String> {
        if webview.label() != "player" {
            return Err("The library transport requires the player window".into());
        }
        let transport = webview.state::<Self>();
        transport.request(request).await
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
