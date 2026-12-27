use super::*;
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::{TcpListener, TcpStream},
    time::{Duration, timeout},
};

async fn upgrade(socket: &mut TcpStream, valid: bool) {
    let mut buffer = Vec::new();
    while !buffer.ends_with(b"\r\n\r\n") {
        assert!(buffer.len() < 16384);
        buffer.push(socket.read_u8().await.unwrap());
    }
    let text = std::str::from_utf8(&buffer).unwrap();
    assert!(text.starts_with("GET /live?token=private HTTP/1.1\r\n"));
    let key = text
        .lines()
        .find_map(|line| {
            let (name, value) = line.split_once(':')?;
            name.eq_ignore_ascii_case("sec-websocket-key")
                .then(|| value.trim())
        })
        .unwrap();
    assert_eq!(STANDARD.decode(key).unwrap().len(), 16);
    let response = if valid {
        accept(key)
    } else {
        accept("incorrect")
    };
    socket.write_all(format!("HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Accept: {response}\r\n\r\n").as_bytes()).await.unwrap();
}

#[tokio::test]
async fn realtime_uses_the_library_transport_and_closes_on_route_change() {
    assert_eq!(
        accept("dGhlIHNhbXBsZSBub25jZQ=="),
        "s3pPLMBiTxaQ9kYGzzhZRbK+xOo="
    );
    timeout(Duration::from_secs(30), async {
        let http = std::sync::Arc::new(LibraryHttp::default());
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = format!("ws://{}/live?token=private", listener.local_addr().unwrap());
        let (tx, mut rx) = mpsc::unbounded_channel();
        let channel = Channel::new(move |message| {
            if let tauri::ipc::InvokeResponseBody::Json(payload) = message {
                assert!(!payload.contains("private"));
                tx.send(serde_json::from_str::<Value>(&payload).unwrap())
                    .unwrap();
            }
            Ok(())
        });
        let owner = http.clone();
        let url = address.clone();
        const ID: &str = "38715b59-4187-40bd-95ca-18bdf41b44db";
        let task = tokio::spawn(async move {
            owner
                .cancellable(Some(ID.into()), run(&owner, ID, &url, &channel))
                .await
        });
        let (mut socket, _) = listener.accept().await.unwrap();
        upgrade(&mut socket, true).await;
        assert_eq!(rx.recv().await.unwrap()["type"], "open");
        socket.write_all(b"\x81\x03one\x81\x03two").await.unwrap();
        assert_eq!(rx.recv().await.unwrap()["data"], "one");
        assert_eq!(rx.recv().await.unwrap()["data"], "two");
        http.sockets.send(ID, "live".into()).unwrap();
        let mut frame = [0; 10];
        socket.read_exact(&mut frame).await.unwrap();
        assert_eq!(&frame[..2], &[0x81, 0x84]);
        for i in 0..4 {
            assert_eq!(frame[i + 2] ^ frame[i + 6], b"live"[i]);
        }
        http.sockets.disconnect();
        assert_eq!(task.await.unwrap().unwrap(), 1001);
        assert!(http.sockets.send(ID, "late".into()).is_err());
        assert!(http.requests.lock().unwrap().active.is_empty());

        let server = tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            upgrade(&mut socket, false).await;
        });
        assert!(handshake(&http, &address).await.is_err());
        server.await.unwrap();
        for rejected in [
            "https://example.invalid",
            "ws://name@localhost",
            "ws://localhost/#fragment",
        ] {
            assert!(handshake(&http, rejected).await.is_err());
        }
    })
    .await
    .unwrap();
}
