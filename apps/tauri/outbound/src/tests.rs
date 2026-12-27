use super::*;
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::{TcpListener, TcpStream},
    time::{Duration, timeout},
};

fn manual(url: &str, bypass: &str) -> Result<Policy, String> {
    Policy::new(Settings {
        mode: Mode::Manual,
        url: url.to_owned(),
        bypass: bypass.to_owned(),
    })
}

fn needs(policy: &Policy, url: &str) -> bool {
    policy.needs_proxy(&Url::parse(url).unwrap())
}

#[test]
fn manual_rules_distinguish_hosts_ports_subdomains_and_networks() {
    let policy = manual(
        "https://proxy.invalid:8443",
        "a.invalid, .b.invalid, *.c.invalid:80, 10.1.0.0/16, [2001:db8::1]:8096, fd01::/16",
    )
    .unwrap();
    for direct in [
        "https://a.invalid",
        "https://b.invalid",
        "http://x.b.invalid:8096",
        "http://x.c.invalid",
        "http://10.1.255.250",
        "https://[2001:db8::1]:8096/path",
        "https://[fd01::ff]",
        "https://127.255.1.1",
        "http://[::1]",
        "https://localhost.",
        "http://x.localhost",
        "http://[::ffff:127.0.0.1]",
        "https://2130706433",
    ] {
        assert!(!needs(&policy, direct), "{direct}");
    }
    for proxied in [
        "https://a.invalid.example",
        "https://x.a.invalid",
        "https://evilb.invalid",
        "https://x.c.invalid",
        "http://c.invalid",
        "http://10.2.0.1",
        "http://[2001:db8::1]",
        "http://[fd02::ff]",
    ] {
        assert!(needs(&policy, proxied), "{proxied}");
    }

    let mut system = Policy::new(Settings::default()).unwrap();
    system.system = Matcher::builder().all("http://proxy.invalid").build();
    system.rules = system_rules("a.invalid,10.1.0.0/16,[2001:db8::1]:8096");
    assert!(!needs(&system, "https://child.a.invalid"));
    assert!(!needs(&system, "http://10.1.1.2"));
    assert!(!needs(&system, "http://[2001:db8::1]:8096"));
    assert!(needs(&system, "https://a.invalid.example"));
    system.rules = system_rules("*");
    assert!(!needs(&system, "http://198.51.100.40"));
    let direct = Policy::new(Settings {
        mode: Mode::Direct,
        ..Settings::default()
    })
    .unwrap();
    assert!(!needs(&direct, "https://media.invalid"));
}

#[test]
fn validation_rejects_malformed_authorities_without_echoing_credentials() {
    for invalid in [
        "socks5://secret@localhost",
        "http://:secret@proxy.invalid",
        "http://x:secret@host/path",
        "https://x:secret@host?query",
        "https://x:secret@host#fragment",
        "http://x%3A:secret@proxy.invalid",
        "http://x:secret%0A@proxy.invalid",
        "http://x:secret%XZ@proxy.invalid",
        "http://x:secret@host:0",
        "http://x:secret@a@b",
        "http://x:secret@bad.domain-",
        "http://x:secret@host:",
    ] {
        let error = manual(invalid, "")
            .err()
            .expect("Invalid endpoint was accepted");
        assert!(!error.contains("secret"));
    }
    for rule in [
        "initial*invalid",
        "https://host",
        "[::1]:0",
        "10.1.0.1/38",
        ".192.0.2.1",
        "a.invalid:65536",
    ] {
        assert!(manual("https://valid.invalid", rule).is_err());
    }
    let endpoint = Endpoint::parse("https://name:p%40ss%3A%23@proxy.invalid:8443").unwrap();
    assert_eq!(endpoint.address.as_str(), "https://proxy.invalid:8443/");
    assert_eq!(
        endpoint.authorization.unwrap(),
        format!("Basic {}", STANDARD.encode("name:p@ss:#"))
    );
}

async fn header(socket: &mut TcpStream) -> String {
    let mut data = Vec::new();
    while !data.ends_with(b"\r\n\r\n") {
        assert!(data.len() < 64 * 1024);
        data.push(socket.read_u8().await.unwrap());
    }
    String::from_utf8(data).unwrap()
}

async fn local() -> TcpListener {
    TcpListener::bind("127.0.0.1:0").await.unwrap()
}

async fn open(request: &str, auth: bool) -> TcpStream {
    let relay = Url::parse(bridge().unwrap()).unwrap();
    let mut socket = TcpStream::connect(("127.0.0.1", relay.port().unwrap()))
        .await
        .unwrap();
    let credentials = format!("{}:{}", relay.username(), relay.password().unwrap());
    socket.write_all(request.as_bytes()).await.unwrap();
    if auth {
        socket
            .write_all(
                format!(
                    "Proxy-Authorization: Basic {}\r\n",
                    STANDARD.encode(credentials)
                )
                .as_bytes(),
            )
            .await
            .unwrap();
    }
    socket.write_all(b"\r\n").await.unwrap();
    socket
}

fn assert_upstream(text: &str) {
    assert_eq!(
        text.to_ascii_lowercase()
            .matches("proxy-authorization:")
            .count(),
        1
    );
    assert!(text.contains(&format!(
        "Proxy-Authorization: Basic {}\r\n",
        STANDARD.encode("media:p@ss")
    )));
    assert!(!text.contains("p@ss"));
    assert!(!text.contains(&STANDARD.encode("mediamanager:")[..12]));
}

async fn exchanges() {
    let proxy = local().await;
    let url = format!("http://media:p%40ss@{}", proxy.local_addr().unwrap());
    activate(manual(&url, "").unwrap());

    let request = "CONNECT films.invalid:443 HTTP/1.1\r\nHost: films.invalid:443\r\n";
    let mut plain = open("GET / HTTP/1.1\r\nHost: localhost\r\n", false).await;
    assert!(
        !header(&mut plain)
            .await
            .to_lowercase()
            .contains("proxy-authenticate:")
    );
    let mut unauthenticated = open(request, false).await;
    let challenge = header(&mut unauthenticated).await;
    assert!(challenge.starts_with("HTTP/1.1 407 "));
    let realm = bridge_realm().unwrap();
    assert_eq!(realm.len(), 43);
    assert!(challenge.contains(&format!("Basic realm=\"{realm}\"")));
    assert!(!bridge().unwrap().contains(realm));
    let mut tunnel = open(request, true).await;
    let (mut peer, _) = proxy.accept().await.unwrap();
    let connect = header(&mut peer).await;
    assert!(connect.starts_with(request));
    assert_upstream(&connect);
    peer.write_all(b"HTTP/1.1 200 Connection Established\r\n\r\n")
        .await
        .unwrap();
    assert!(header(&mut tunnel).await.starts_with("HTTP/1.1 200 "));
    tunnel.write_all(b"opaque").await.unwrap();
    let mut buf = [0; 6];
    peer.read_exact(&mut buf).await.unwrap();
    assert_eq!(&buf, b"opaque");
    peer.write_all(b"return").await.unwrap();
    tunnel.read_exact(&mut buf).await.unwrap();
    assert_eq!(&buf, b"return");

    let _ = rustls::crypto::ring::default_provider().install_default();
    let http = reqwest::Client::builder()
        .no_proxy()
        .proxy(reqwest::Proxy::all(bridge().unwrap()).unwrap())
        .build()
        .unwrap();
    let client = http.clone();
    let download = tokio::spawn(async move {
        client
            .get("http://films.invalid/image?id=1")
            .header("Range", "bytes=4-6")
            .send()
            .await
            .unwrap()
            .bytes()
            .await
            .unwrap()
    });
    let (mut peer, _) = proxy.accept().await.unwrap();
    let incoming = header(&mut peer).await;
    assert!(incoming.starts_with("GET http://films.invalid/image?id=1 HTTP/1.1\r\n"));
    assert!(
        incoming
            .to_ascii_lowercase()
            .contains("range: bytes=4-6\r\n")
    );
    assert_upstream(&incoming);
    peer.write_all(b"HTTP/1.1 206 Partial Content\r\nContent-Range: bytes 4-6/7\r\nContent-Length: 3\r\n\r\nend").await.unwrap();
    assert_eq!(&download.await.unwrap()[..], b"end");

    let mut socket = open("GET ws://films.invalid/live HTTP/1.1\r\nHost: films.invalid\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n", true).await;
    let (mut peer, _) = proxy.accept().await.unwrap();
    let incoming = header(&mut peer).await;
    assert!(incoming.starts_with("GET http://films.invalid/live HTTP/1.1\r\n"));
    assert!(incoming.contains("Connection: Upgrade\r\n"));
    assert_upstream(&incoming);
    peer.write_all(b"HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\nframes").await.unwrap();
    assert!(header(&mut socket).await.starts_with("HTTP/1.1 101 "));
    socket.read_exact(&mut buf).await.unwrap();
    assert_eq!(&buf, b"frames");
    socket.write_all(b"writes").await.unwrap();
    peer.read_exact(&mut buf).await.unwrap();
    assert_eq!(&buf, b"writes");

    let origin = local().await;
    let address = origin.local_addr().unwrap();
    let upload = tokio::spawn(async move {
        http.post(format!("http://{address}/item"))
            .body("update")
            .send()
            .await
            .unwrap()
            .status()
    });
    let (mut direct, _) = origin.accept().await.unwrap();
    let incoming = header(&mut direct).await;
    assert!(incoming.starts_with("POST /item HTTP/1.1\r\n"));
    assert!(
        !incoming
            .to_ascii_lowercase()
            .contains("proxy-authorization")
    );
    direct.read_exact(&mut buf).await.unwrap();
    assert_eq!(&buf, b"update");
    direct
        .write_all(b"HTTP/1.1 204 No Content\r\n\r\n")
        .await
        .unwrap();
    assert_eq!(upload.await.unwrap(), 204);

    // The local relay must authenticate an HTTPS upstream before sending
    // either a proxy credential or a destination request.
    activate(manual(&url.replacen("http:", "https:", 1), "").unwrap());
    let mut tunnel = open(request, true).await;
    let (mut peer, _) = proxy.accept().await.unwrap();
    assert_eq!(peer.read_u8().await.unwrap(), 0x16);
    drop(peer);
    assert!(header(&mut tunnel).await.starts_with("HTTP/1.1 502 "));
    block();
    assert!(current().unavailable());
    let mut blocked = open(request, true).await;
    assert!(header(&mut blocked).await.starts_with("HTTP/1.1 502 "));
    activate(Policy::new(Settings::default()).unwrap());
}

#[tokio::test]
async fn authenticated_relay_routes_downloads_uploads_and_tunnels_and_fails_closed() {
    timeout(Duration::from_secs(30), exchanges()).await.unwrap();
}
