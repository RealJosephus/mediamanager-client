use reqwest::{
    Client, Method,
    header::{HeaderName, HeaderValue, LOCATION},
};
use serde::{Deserialize, Serialize};
use std::{sync::OnceLock, time::Duration};
use tauri::{Manager, Runtime, Webview};

const MAX_REPLY: usize = 32 * 1024 * 1024;
const MAX_BODY: usize = 1024 * 1024;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct LibraryHttpRequest {
    base: String,
    url: String,
    method: String,
    headers: Vec<(String, String)>,
    body: Option<String>,
    follow: bool,
    timeout_ms: Option<u64>,
}

#[derive(Serialize)]
pub struct LibraryHttpReply {
    status: u16,
    headers: Vec<(&'static str, String)>,
    body: Option<String>,
    redirected: bool,
}

#[derive(Default)]
pub struct LibraryHttp(OnceLock<Result<Client, String>>);

impl LibraryHttp {
    fn client(&self) -> Result<&Client, String> {
        self.0
            .get_or_init(|| {
                let mut roots = rustls::RootCertStore::empty();
                roots.extend(webpki_roots::TLS_SERVER_ROOTS.iter().cloned());
                roots.add_parsable_certificates(rustls_native_certs::load_native_certs().certs);
                let tls = rustls::ClientConfig::builder()
                    .with_root_certificates(roots)
                    .with_no_client_auth();
                Client::builder()
                    .tls_backend_preconfigured(tls)
                    .redirect(reqwest::redirect::Policy::none())
                    .connect_timeout(Duration::from_secs(8))
                    .timeout(Duration::from_secs(20))
                    .build()
                    .map_err(|_| "Cannot initialize the library HTTP client".to_owned())
            })
            .as_ref()
            .map_err(Clone::clone)
    }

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
        let path = base.path().trim_end_matches('/');
        if base.query().is_some()
            || base.origin() != url.origin()
            || (!path.is_empty()
                && url.path() != path
                && !url
                    .path()
                    .strip_prefix(path)
                    .is_some_and(|tail| tail.starts_with('/')))
        {
            return Err("The request is outside the connected source".into());
        }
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
        ) || request.headers.len() > 16
            || request
                .timeout_ms
                .is_some_and(|timeout| !(1..=900_000).contains(&timeout))
            || request
                .body
                .as_ref()
                .is_some_and(|body| body.len() > MAX_BODY)
            || request.follow
                && (method != Method::HEAD || !request.headers.is_empty() || request.body.is_some())
        {
            return Err("Invalid library request".into());
        }
        let mut headers = reqwest::header::HeaderMap::new();
        for (name, value) in request.headers {
            let header =
                HeaderName::from_bytes(name.as_bytes()).map_err(|_| "Invalid request header")?;
            if !matches!(
                header.as_str(),
                "authorization"
                    | "x-emby-authorization"
                    | "x-emby-token"
                    | "content-type"
                    | "accept"
                    | "user-agent"
            ) {
                return Err("Unsupported library request header".into());
            }
            headers.insert(
                header,
                HeaderValue::from_str(&value).map_err(|_| "Invalid request header value")?,
            );
        }
        let client = self.client()?;
        for hop in 0..=4 {
            let mut outbound = client
                .request(method.clone(), url.clone())
                .headers(headers.clone());
            if let Some(timeout) = request.timeout_ms {
                outbound = outbound.timeout(Duration::from_millis(timeout));
            }
            if let Some(ref body) = request.body {
                outbound = outbound.body(body.clone());
            }
            let mut response = outbound
                .send()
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
                url = super::network::media_url(next.as_str())?;
                continue;
            }
            let status = response.status().as_u16();
            let headers = [
                "content-type",
                "content-length",
                "content-range",
                "accept-ranges",
                "etag",
                "x-stream-strip-mode",
            ]
            .into_iter()
            .filter_map(|name| {
                Some((
                    name,
                    response.headers().get(name)?.to_str().ok()?.to_owned(),
                ))
            })
            .collect();
            let body = if method == Method::HEAD || matches!(status, 204 | 205 | 304) {
                None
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
                Some(String::from_utf8(bytes).map_err(|_| "Invalid source response encoding")?)
            };
            return Ok(LibraryHttpReply {
                status,
                headers,
                body,
                redirected: hop > 0,
            });
        }
        Err("The source returned too many redirects".into())
    }
}
