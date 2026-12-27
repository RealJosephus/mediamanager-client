use super::*;
use std::{
    io::{ErrorKind, Read, Write},
    net::{SocketAddr, TcpListener},
    thread,
};
use tokio::time::timeout;

const FIRST: &str = "402eb77e-3c83-4d1f-87fd-3a4b64ab38b9";
const NEXT: &str = "4038aed7-c9c1-4f2a-bd99-cf2ad3f6b69b";
const LIMIT: Duration = Duration::from_secs(5);

fn request(address: SocketAddr, tls: bool) -> LibraryHttpRequest {
    let scheme = if tls { "https" } else { "http" };
    let base = format!("{scheme}://{address}/");
    LibraryHttpRequest {
        plugin_id: "source-jellyfin".into(),
        url: format!("{base}Items?SearchTerm=movie"),
        base,
        method: "GET".into(),
        headers: vec![],
        session_cookies: None,
        body: None,
        binary: None,
        follow: false,
        timeout_ms: Some(120_000),
    }
}

#[test]
fn early_cancellation_never_opens_a_socket_and_late_cancellation_cannot_stop_a_new_search() {
    let http = Arc::new(LibraryHttp::default());
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let address = listener.local_addr().unwrap();
    assert!(http.cancel("not-an-id".into()).is_err());
    assert!(http.register(Some("not-an-id".into())).is_err());
    http.cancel(FIRST.into()).unwrap();
    http.cancel(FIRST.into()).unwrap();
    tauri::async_runtime::block_on(async {
        let result = http
            .cancellable(Some(FIRST.into()), http.request(request(address, false)))
            .await;
        assert_eq!(result.err().as_deref(), Some("aborted"));
    });
    listener.set_nonblocking(true).unwrap();
    assert_eq!(listener.accept().unwrap_err().kind(), ErrorKind::WouldBlock);
    listener.set_nonblocking(false).unwrap();
    let control = http.clone();
    let server = thread::spawn(move || {
        let (mut peer, _) = listener.accept().unwrap();
        peer.set_read_timeout(Some(LIMIT)).unwrap();
        read_request(&mut peer);
        assert!(control.register(Some(NEXT.into())).is_err());
        control.cancel(FIRST.into()).unwrap();
        peer.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok")
            .unwrap();
    });
    tauri::async_runtime::block_on(async {
        let reply = timeout(
            LIMIT,
            http.cancellable(Some(NEXT.into()), http.request(request(address, false))),
        )
        .await
        .unwrap()
        .unwrap();
        assert_eq!(reply.status, 200);
        assert_eq!(reply.body.as_deref(), Some("ok"));
    });
    server.join().unwrap();
    assert!(http.requests.lock().unwrap().active.is_empty());
}

fn read_request(peer: &mut std::net::TcpStream) {
    let mut bytes = Vec::new();
    while !bytes.ends_with(b"\r\n\r\n") {
        let mut byte = [0];
        peer.read_exact(&mut byte).unwrap();
        bytes.push(byte[0]);
    }
    assert!(bytes.starts_with(b"GET /Items?SearchTerm=movie HTTP/1.1\r\n"));
}

#[derive(Clone, Copy, Debug)]
enum Stall {
    Handshake,
    Headers,
    Body,
    WindowClosed,
}

#[test]
fn cancellation_disconnects_a_stalled_origin_at_each_phase_before_the_request_timeout() {
    for phase in [
        Stall::Handshake,
        Stall::Headers,
        Stall::Body,
        Stall::WindowClosed,
    ] {
        let http = Arc::new(LibraryHttp::default());
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        let (stalled, waiting) = oneshot::channel();
        let (closed, disconnected) = oneshot::channel();
        let server = thread::spawn(move || {
            let (mut peer, _) = listener.accept().unwrap();
            peer.set_read_timeout(Some(LIMIT)).unwrap();
            peer.set_write_timeout(Some(LIMIT)).unwrap();
            match phase {
                Stall::Handshake => {
                    // Consume ClientHello but never send a TLS reply.
                    let mut record = [0; 5];
                    peer.read_exact(&mut record).unwrap();
                    assert_eq!(record[0], 22);
                    let size = u16::from_be_bytes([record[3], record[4]]);
                    peer.read_exact(&mut vec![0; usize::from(size)]).unwrap();
                }
                Stall::Headers => {
                    read_request(&mut peer);
                    peer.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: ")
                        .unwrap();
                }
                Stall::Body | Stall::WindowClosed => {
                    read_request(&mut peer);
                    peer.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 16777216\r\n\r\n")
                        .unwrap();
                    // More than the socket can buffer. The client must be
                    // draining response chunks before the cancellation.
                    for _ in 0..256 {
                        peer.write_all(&[b'x'; 32768]).unwrap();
                    }
                }
            }
            stalled.send(()).unwrap();
            match peer.read(&mut [0]) {
                Ok(0) => (),
                Err(error) if error.kind() == ErrorKind::ConnectionReset => (),
                other => panic!("Origin still connected during {phase:?}: {other:?}"),
            }
            closed.send(()).unwrap();
        });
        tauri::async_runtime::block_on(async {
            let transport = http.clone();
            let anonymous = matches!(phase, Stall::WindowClosed);
            let job = tauri::async_runtime::spawn(async move {
                let id = (!anonymous).then(|| FIRST.to_owned());
                let request = request(address, matches!(phase, Stall::Handshake));
                transport.cancellable(id, transport.request(request)).await
            });
            timeout(LIMIT, waiting).await.unwrap().unwrap();
            if anonymous {
                http.close();
                assert!(http.register(Some(NEXT.into())).is_err());
            } else {
                http.cancel(FIRST.into()).unwrap();
            }
            let result = timeout(LIMIT, job).await.unwrap().unwrap();
            assert_eq!(result.err().as_deref(), Some("aborted"), "{phase:?}");
            timeout(LIMIT, disconnected).await.unwrap().unwrap();
        });
        server.join().unwrap();
        let state = http.requests.lock().unwrap();
        assert!(state.active.is_empty() && state.early.is_empty());
    }
}

#[test]
fn abandoning_the_ipc_future_releases_the_request_id_and_window_close_drains_all_waiters() {
    let http = Arc::new(LibraryHttp::default());
    tauri::async_runtime::block_on(async {
        let start = |id: &'static str| {
            let http = http.clone();
            let (ready, waiting) = oneshot::channel();
            let task = tauri::async_runtime::spawn(async move {
                http.cancellable(Some(id.into()), async move {
                    ready.send(()).unwrap();
                    std::future::pending::<Result<(), String>>().await
                })
                .await
            });
            (task, waiting)
        };
        let (task, ready) = start(FIRST);
        timeout(LIMIT, ready).await.unwrap().unwrap();
        task.abort();
        assert!(timeout(LIMIT, task).await.unwrap().is_err());
        assert!(http.requests.lock().unwrap().active.is_empty());
        let (first, started) = start(FIRST);
        let (next, running) = start(NEXT);
        timeout(LIMIT, started).await.unwrap().unwrap();
        timeout(LIMIT, running).await.unwrap().unwrap();
        http.close();
        for task in [first, next] {
            assert_eq!(
                timeout(LIMIT, task).await.unwrap().unwrap().unwrap_err(),
                "aborted"
            );
        }
        assert!(http.requests.lock().unwrap().active.is_empty());
    });
}
