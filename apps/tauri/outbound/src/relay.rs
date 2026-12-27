//! FFmpeg, URLSession and Android share an authenticated local HTTP proxy.
//! Origin HTTPS remains an opaque CONNECT tunnel. TLS for an HTTPS upstream
//! terminates here, independently of any per-origin certificate exception.
use super::{Endpoint, address, current, loopback};
use base64::{
    Engine as _,
    engine::general_purpose::{STANDARD, URL_SAFE_NO_PAD},
};
use ring::rand::{SecureRandom, SystemRandom};
use rustls::{ClientConfig, RootCertStore, pki_types::ServerName};
use std::io::{self, ErrorKind};
use std::sync::{Arc, OnceLock};
use std::time::Duration;
use tokio::{
    io::{
        AsyncBufReadExt, AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt, BufReader, copy,
        copy_bidirectional_with_sizes,
    },
    net::{TcpListener, TcpStream},
    sync::Semaphore,
    time::timeout,
};
use tokio_rustls::TlsConnector;
use url::{Position, Url};

const LIMIT: usize = 64 * 1024;
const FAILED: &[u8] = b"HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\nContent-Length: 0\r\n\r\n";

trait Stream: AsyncRead + AsyncWrite + Unpin + Send {}
impl<T: AsyncRead + AsyncWrite + Unpin + Send> Stream for T {}
type Pipe = Box<dyn Stream>;

enum Connection {
    Tunnel(Pipe),
    Request {
        remote: Pipe,
        upgrade: bool,
        head_only: bool,
        upload: Framing,
        buffered: Vec<u8>,
    },
}

struct Access {
    header: String,
    challenge: String,
    port: u16,
}

pub fn bridge() -> Result<&'static str, String> {
    static URL: OnceLock<io::Result<String>> = OnceLock::new();
    URL.get_or_init(start)
        .as_deref()
        .map_err(|_| "Cannot start the native proxy bridge".to_owned())
}

pub fn bridge_realm() -> Result<&'static str, String> {
    static REALM: OnceLock<io::Result<String>> = OnceLock::new();
    REALM
        .get_or_init(random_secret)
        .as_deref()
        .map_err(|_| "Cannot prepare proxy authentication".to_owned())
}

fn random_secret() -> io::Result<String> {
    let mut random = [0; 32];
    SystemRandom::new()
        .fill(&mut random)
        .map_err(|_| io::Error::other("Random source unavailable"))?;
    Ok(URL_SAFE_NO_PAD.encode(random))
}

fn token() -> io::Result<String> {
    Ok(format!("mediamanager:{}", random_secret()?))
}

#[cfg(any(target_os = "linux", target_os = "macos", windows))]
static EXTRACTORS: std::sync::LazyLock<std::sync::Mutex<std::collections::HashSet<String>>> =
    std::sync::LazyLock::new(std::sync::Mutex::default);

/// A distinct local credential valid only for the lifetime of a single
/// operator-installed sidecar. It is never put in the process argument list.
#[cfg(any(target_os = "linux", target_os = "macos", windows))]
pub struct ExtractionProxy {
    local: Url,
    header: String,
}

#[cfg(any(target_os = "linux", target_os = "macos", windows))]
impl ExtractionProxy {
    pub fn new() -> Result<Self, &'static str> {
        let mut local = Url::parse(bridge().map_err(|_| "request")?).map_err(|_| "request")?;
        let token = token().map_err(|_| "request")?;
        let (_, password) = token.split_once(':').ok_or("request")?;
        local.set_password(Some(password)).map_err(|_| "request")?;
        let header = format!("Basic {}", STANDARD.encode(token));
        EXTRACTORS
            .lock()
            .map_err(|_| "request")?
            .insert(header.clone());
        Ok(Self { local, header })
    }

    pub fn configure(&self, command: &mut std::process::Command) {
        for name in ["http_proxy", "https_proxy", "all_proxy"] {
            command.env(name, self.local.as_str());
        }
    }

    pub fn present_in(&self, text: &str) -> bool {
        text.contains(self.local.password().expect("local credential"))
            || text.contains(&self.header[6..])
    }
}

#[cfg(any(target_os = "linux", target_os = "macos", windows))]
impl Drop for ExtractionProxy {
    fn drop(&mut self) {
        if let Ok(mut keys) = EXTRACTORS.lock() {
            keys.remove(&self.header);
        }
    }
}

fn authorized(access: &Access, value: &[u8]) -> bool {
    if value == access.header.as_bytes() {
        return true;
    }
    #[cfg(any(target_os = "linux", target_os = "macos", windows))]
    if let Ok(key) = std::str::from_utf8(value)
        && let Ok(keys) = EXTRACTORS.lock()
    {
        return keys.contains(key);
    }
    false
}

fn start() -> io::Result<String> {
    let token = token()?;
    let listener = std::net::TcpListener::bind((std::net::Ipv4Addr::LOCALHOST, 0))?;
    listener.set_nonblocking(true)?;
    let port = listener.local_addr()?.port();
    let realm = bridge_realm().map_err(io::Error::other)?;
    let access = Arc::new(Access {
        header: format!("Basic {}", STANDARD.encode(&token)),
        challenge: format!(
            "HTTP/1.1 407 Proxy Authentication Required\r\nProxy-Authenticate: Basic realm=\"{realm}\"\r\nConnection: close\r\nContent-Length: 0\r\n\r\n"
        ),
        port,
    });
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()?;
    std::thread::Builder::new()
        .name("media-proxy".into())
        .spawn(move || {
            runtime.block_on(async move {
                let Ok(listener) = TcpListener::from_std(listener) else {
                    return;
                };
                let slots = Arc::new(Semaphore::new(128));
                loop {
                    let Ok((mut client, _)) = listener.accept().await else {
                        tokio::time::sleep(Duration::from_millis(100)).await;
                        continue;
                    };
                    let Ok(slot) = slots.clone().try_acquire_owned() else {
                        continue;
                    };
                    let access = access.clone();
                    tokio::spawn(async move {
                        let _slot = slot;
                        let connected =
                            timeout(Duration::from_secs(12), connect(&mut client, &access)).await;
                        match connected {
                            Ok(Ok(Some(Connection::Request {
                                mut remote,
                                upgrade,
                                head_only,
                                upload,
                                buffered,
                            }))) => {
                                let _ = response(
                                    &mut client,
                                    &mut remote,
                                    upgrade,
                                    head_only,
                                    upload,
                                    &buffered,
                                )
                                .await;
                            }
                            Ok(Ok(Some(Connection::Tunnel(mut peer)))) => {
                                let _ = copy_bidirectional_with_sizes(
                                    &mut client,
                                    &mut peer,
                                    16 * 1024,
                                    64 * 1024,
                                )
                                .await;
                            }
                            Ok(Ok(None)) => {}
                            _ => {
                                let _ = client.write_all(FAILED).await;
                            }
                        }
                    });
                }
            });
        })?;
    Ok(format!("http://{token}@127.0.0.1:{port}"))
}

fn invalid() -> io::Error {
    ErrorKind::InvalidData.into()
}

// Bound the entire chain of informational and final headers, including
// replies split across reads or coalesced with the start of the body.
async fn head(stream: &mut (impl AsyncRead + Unpin), reply: bool) -> io::Result<(Vec<u8>, usize)> {
    let mut bytes = Vec::with_capacity(4096);
    let mut block = [0; 4096];
    let (mut start, mut seen) = (0, 0);
    loop {
        if let Some(at) = bytes[start..].windows(4).position(|w| w == b"\r\n\r\n") {
            let end = start + at + 4;
            seen += end;
            if seen > LIMIT {
                return Err(invalid());
            }
            if reply {
                let mut fields = [httparse::EMPTY_HEADER; 256];
                let mut message = httparse::Response::new(&mut fields);
                if message
                    .parse(&bytes[..end])
                    .map_err(|_| invalid())?
                    .is_partial()
                {
                    return Err(invalid());
                }
                if matches!(message.code, Some(100 | 102..=199)) {
                    bytes.drain(..end);
                    start = 0;
                    continue;
                }
            }
            return Ok((bytes, end));
        }
        if seen + bytes.len() >= LIMIT {
            return Err(invalid());
        }
        start = bytes.len().saturating_sub(3);
        let count = stream.read(&mut block).await?;
        if count == 0 {
            return Err(invalid());
        }
        bytes.extend_from_slice(&block[..count]);
    }
}

fn connector() -> io::Result<TlsConnector> {
    static TLS: OnceLock<Option<TlsConnector>> = OnceLock::new();
    TLS.get_or_init(|| {
        let mut roots = RootCertStore::empty();
        roots.extend(webpki_roots::TLS_SERVER_ROOTS.iter().cloned());
        roots.add_parsable_certificates(rustls_native_certs::load_native_certs().certs);
        let config =
            ClientConfig::builder_with_provider(Arc::new(rustls::crypto::ring::default_provider()))
                .with_safe_default_protocol_versions()
                .ok()?
                .with_root_certificates(roots)
                .with_no_client_auth();
        Some(TlsConnector::from(Arc::new(config)))
    })
    .clone()
    .ok_or_else(invalid)
}

async fn peer(server: &Url, tls: bool, access: &Access) -> io::Result<Pipe> {
    let host = address(server.host_str().ok_or_else(invalid)?);
    let port = server.port_or_known_default().ok_or_else(invalid)?;
    if port == access.port && loopback(host) {
        return Err(invalid());
    }
    let stream = TcpStream::connect((host, port)).await?;
    if tls {
        let name = ServerName::try_from(host.to_owned()).map_err(|_| invalid())?;
        return Ok(Box::new(connector()?.connect(name, stream).await?));
    }
    Ok(Box::new(stream))
}

fn proxy_auth(bytes: &mut Vec<u8>, upstream: &Option<Endpoint>) {
    if let Some(value) = upstream.as_ref().and_then(|p| p.authorization.as_ref()) {
        bytes.extend_from_slice(b"Proxy-Authorization: ");
        bytes.extend_from_slice(value.as_bytes());
        bytes.extend_from_slice(b"\r\n");
    }
}

async fn connect(client: &mut TcpStream, access: &Access) -> io::Result<Option<Connection>> {
    let (bytes, end) = head(client, false).await?;
    let mut headers = [httparse::EMPTY_HEADER; 256];
    let mut request = httparse::Request::new(&mut headers);
    if request
        .parse(&bytes[..end])
        .map_err(|_| invalid())?
        .is_partial()
    {
        return Err(invalid());
    }
    let method = request.method.ok_or_else(invalid)?;
    let path = request.path.ok_or_else(invalid)?;
    let tunnel = method == "CONNECT";
    let mut target = if tunnel {
        if path.contains(['/', '?', '#', '@', '\\'])
            || !path
                .rsplit_once(':')
                .is_some_and(|(_, port)| port.parse::<u16>().is_ok_and(|n| n > 0))
        {
            return Err(invalid());
        }
        Url::parse(&format!("https://{path}/"))
    } else {
        Url::parse(path)
    }
    .map_err(|_| invalid())?;
    if !tunnel && target.scheme() == "ws" {
        target.set_scheme("http").map_err(|_| invalid())?;
    }
    if !target.has_host()
        || (!tunnel && target.scheme() != "http")
        || !target.username().is_empty()
        || target.password().is_some()
        || target.fragment().is_some()
    {
        return Err(invalid());
    }
    // A direct HTTP request to the loopback port must never yield a
    // browser proxy challenge. Require CONNECT or an absolute target first.
    if !request
        .headers
        .iter()
        .any(|h| h.name.eq_ignore_ascii_case("proxy-authorization") && authorized(access, h.value))
    {
        client.write_all(access.challenge.as_bytes()).await?;
        return Ok(None);
    }
    let upload = framing(request.headers, Framing::Fixed(0))?;
    if tunnel && !matches!(upload, Framing::Fixed(0)) {
        return Err(invalid());
    }
    let upstream = current().endpoint(&target).map_err(|_| invalid())?;
    let mut remote = if let Some(proxy) = &upstream {
        peer(&proxy.address, proxy.address.scheme() == "https", access).await?
    } else {
        peer(&target, false, access).await?
    };
    if tunnel {
        if upstream.is_some() {
            let authority = format!(
                "{}:{}",
                target.host_str().ok_or_else(invalid)?,
                target.port_or_known_default().ok_or_else(invalid)?
            );
            let mut request =
                format!("CONNECT {authority} HTTP/1.1\r\nHost: {authority}\r\n").into_bytes();
            proxy_auth(&mut request, &upstream);
            request.extend_from_slice(b"\r\n");
            remote.write_all(&request).await?;
            remote.flush().await?;
            let (response, end) = head(&mut remote, true).await?;
            let mut headers = [httparse::EMPTY_HEADER; 128];
            let mut reply = httparse::Response::new(&mut headers);
            if reply
                .parse(&response[..end])
                .map_err(|_| invalid())?
                .is_partial()
                || !matches!(reply.code, Some(200..=299))
                || end != response.len()
            {
                return Err(invalid());
            }
        }
        client
            .write_all(b"HTTP/1.1 200 Connection Established\r\n\r\n")
            .await?;
        remote.write_all(&bytes[end..]).await?;
        remote.flush().await?;
        Ok(Some(Connection::Tunnel(remote)))
    } else {
        let location = if upstream.is_some() {
            target.as_str()
        } else {
            &target[Position::BeforePath..]
        };
        let mut outbound = format!("{method} {location} HTTP/1.1\r\n").into_bytes();
        let mut upgrade = false;
        for header in request.headers.iter() {
            if [
                "proxy-authorization",
                "proxy-connection",
                "connection",
                "keep-alive",
            ]
            .iter()
            .any(|h| header.name.eq_ignore_ascii_case(h))
            {
                continue;
            }
            if header.name.eq_ignore_ascii_case("expect") {
                if !header.value.eq_ignore_ascii_case(b"100-continue") {
                    return Err(invalid());
                }
                client.write_all(b"HTTP/1.1 100 Continue\r\n\r\n").await?;
                continue;
            }
            if header.name.eq_ignore_ascii_case("upgrade") {
                if !header.value.eq_ignore_ascii_case(b"websocket") {
                    return Err(invalid());
                }
                upgrade = true;
            }
            outbound.extend_from_slice(header.name.as_bytes());
            outbound.extend_from_slice(b": ");
            outbound.extend_from_slice(header.value);
            outbound.extend_from_slice(b"\r\n");
        }
        proxy_auth(&mut outbound, &upstream);
        // Bind a plain HTTP connection to a single destination and policy.
        // Do not allow a pooled follow-up request to carry old proxy credentials.
        outbound.extend_from_slice(if upgrade {
            b"Connection: Upgrade\r\n\r\n"
        } else {
            b"Connection: close\r\n\r\n"
        });
        remote.write_all(&outbound).await?;
        remote.flush().await?;
        Ok(Some(Connection::Request {
            remote,
            upgrade,
            head_only: method == "HEAD",
            upload,
            buffered: bytes[end..].to_vec(),
        }))
    }
}

enum Framing {
    Fixed(u64),
    Chunked,
    Close,
}

// Never admit two interpretations of a message boundary. Body sizes control
// streamed reads only, never allocations (seekable films can be many GiB).
fn framing(headers: &[httparse::Header<'_>], default: Framing) -> io::Result<Framing> {
    let mut frame = None;
    for field in headers {
        let next = if field.name.eq_ignore_ascii_case("content-length") {
            if !field.value.iter().all(u8::is_ascii_digit) {
                return Err(invalid());
            }
            let length = std::str::from_utf8(field.value)
                .map_err(|_| invalid())?
                .parse()
                .map_err(|_| invalid())?;
            Framing::Fixed(length)
        } else if field.name.eq_ignore_ascii_case("transfer-encoding") {
            if !field.value.eq_ignore_ascii_case(b"chunked") {
                return Err(invalid());
            }
            Framing::Chunked
        } else {
            continue;
        };
        if frame.replace(next).is_some() {
            return Err(invalid());
        }
    }
    Ok(frame.unwrap_or(default))
}

async fn transfer(
    initial: &[u8],
    source: &mut (impl AsyncRead + Unpin),
    target: &mut (impl AsyncWrite + Unpin),
    frame: Framing,
) -> io::Result<()> {
    let mut input = initial.chain(source);
    match frame {
        Framing::Close => {
            copy(&mut input, target).await?;
        }
        Framing::Fixed(length) => {
            if copy(&mut input.take(length), target).await? != length {
                return Err(invalid());
            }
        }
        Framing::Chunked => {
            let mut reader = BufReader::new(input);
            let mut line = Vec::new();
            loop {
                line.clear();
                (&mut reader)
                    .take(1024)
                    .read_until(b'\n', &mut line)
                    .await?;
                let httparse::Status::Complete((end, size)) =
                    httparse::parse_chunk_size(&line).map_err(|_| invalid())?
                else {
                    return Err(invalid());
                };
                if end != line.len() {
                    return Err(invalid());
                }
                if size == 0 {
                    break;
                }
                target.write_all(format!("{size:x}\r\n").as_bytes()).await?;
                let mut remaining = size;
                while remaining > 0 {
                    let bytes = reader.fill_buf().await?;
                    if bytes.is_empty() {
                        return Err(invalid());
                    }
                    let count = remaining.min(bytes.len() as u64) as usize;
                    target.write_all(&bytes[..count]).await?;
                    reader.consume(count);
                    remaining -= count as u64;
                }
                if reader.read_u16().await? != 0x0d0a {
                    return Err(invalid());
                }
                target.write_all(b"\r\n").await?;
            }
            // Validate trailers independently and forbid credentials or fields
            // that could change routing or the framing already forwarded.
            line.clear();
            loop {
                let start = line.len();
                let count = (&mut reader)
                    .take((LIMIT - start) as u64)
                    .read_until(b'\n', &mut line)
                    .await?;
                if count == 0 || !line.ends_with(b"\r\n") {
                    return Err(invalid());
                }
                if count == 2 {
                    break;
                }
            }
            let mut fields = [httparse::EMPTY_HEADER; 128];
            let httparse::Status::Complete((end, trailers)) =
                httparse::parse_headers(&line, &mut fields).map_err(|_| invalid())?
            else {
                return Err(invalid());
            };
            if end != line.len()
                || trailers.iter().any(|h| {
                    let name = h.name.to_ascii_lowercase();
                    name.starts_with("proxy-")
                        || matches!(
                            name.as_str(),
                            "content-length"
                                | "transfer-encoding"
                                | "connection"
                                | "host"
                                | "authorization"
                                | "upgrade"
                                | "trailer"
                        )
                })
            {
                return Err(invalid());
            }
            target.write_all(b"0\r\n").await?;
            target.write_all(&line).await?;
        }
    }
    target.flush().await
}

async fn response(
    client: &mut TcpStream,
    remote: &mut Pipe,
    upgrade: bool,
    head_only: bool,
    upload: Framing,
    buffered: &[u8],
) -> io::Result<()> {
    // An origin may reject an upload while it is still arriving. Keep a
    // partially read response head alive when the upload finishes first.
    let mut extra = [0; 1];
    let ((bytes, end), early) = {
        let (mut input, mut output) = tokio::io::split(&mut *remote);
        let mut incoming = std::pin::pin!(head(&mut input, true));
        let reply = tokio::select! {
            biased;
            sent = transfer(buffered, client, &mut output, upload) => { sent?; None },
            ready = &mut incoming => Some(ready?),
        };
        match reply {
            Some(data) => (data, true),
            None => tokio::select! {
                result = incoming => (result?, false),
                _ = client.read(&mut extra) => return Ok(()),
            },
        }
    };
    let mut headers = [httparse::EMPTY_HEADER; 256];
    let mut reply = httparse::Response::new(&mut headers);
    if reply
        .parse(&bytes[..end])
        .map_err(|_| invalid())?
        .is_partial()
    {
        return Err(invalid());
    }
    let status = reply.code.ok_or_else(invalid)?;
    let websocket = status == 101 && upgrade;
    if status == 407 || (status < 200 && !websocket) {
        return client.write_all(FAILED).await;
    }
    let mut output =
        bytes[..bytes.iter().position(|b| *b == b'\n').ok_or_else(invalid)? + 1].to_vec();
    let frame = framing(reply.headers, Framing::Close)?;
    for header in reply.headers.iter() {
        if [
            "proxy-authenticate",
            "proxy-authentication-info",
            "proxy-connection",
            "connection",
            "keep-alive",
        ]
        .iter()
        .any(|h| header.name.eq_ignore_ascii_case(h))
        {
            continue;
        }
        output.extend_from_slice(header.name.as_bytes());
        output.extend_from_slice(b": ");
        output.extend_from_slice(header.value);
        output.extend_from_slice(b"\r\n");
    }
    output.extend_from_slice(if websocket {
        b"Connection: Upgrade\r\n\r\n"
    } else {
        b"Connection: close\r\n\r\n"
    });
    client.write_all(&output).await?;
    let buffered = &bytes[end..];
    if websocket {
        client.write_all(buffered).await?;
        copy_bidirectional_with_sizes(client, remote, 16 * 1024, 64 * 1024).await?;
    } else if !head_only && !matches!(status, 204 | 304) {
        let (mut reader, mut writer) = client.split();
        tokio::select! {
            result = transfer(buffered, remote, &mut writer, frame) => { result?; },
            _ = reader.read(&mut extra), if !early => {}
        }
    }
    if early {
        // Send the final status before draining a small amount of in-flight
        // upload data. Never forward another request on this connection.
        client.shutdown().await?;
        let _ = timeout(
            Duration::from_millis(250),
            copy(&mut client.take(256 * 1024), &mut tokio::io::sink()),
        )
        .await;
    }
    Ok(())
}
