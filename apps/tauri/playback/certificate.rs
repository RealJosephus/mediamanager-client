//! Certificate exceptions belong to one HTTPS origin in this process. No URLs,
//! credentials or request bodies cross the prompt channel.
use super::Clients;
use rustls::{
    CertificateError, DigitallySignedStruct, Error, OtherError, RootCertStore, SignatureScheme,
    client::{
        WebPkiServerVerifier,
        danger::{HandshakeSignatureValid, ServerCertVerified, ServerCertVerifier},
    },
    pki_types::{CertificateDer, ServerName, UnixTime},
};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    collections::HashMap,
    sync::{Arc, Mutex, Weak},
    time::Duration,
};
use tauri::ipc::Channel;
use tokio::sync::watch;

#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) struct Denial {
    name: ServerName<'static>,
    fingerprint: [u8; 32],
    reason: &'static str,
}

impl std::fmt::Display for Denial {
    fn fmt(&self, out: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        out.write_str("Untrusted server certificate")
    }
}
impl std::error::Error for Denial {}

fn denial(mut error: &(dyn std::error::Error + 'static)) -> Option<Denial> {
    loop {
        if let Some(Error::Other(detail)) = error.downcast_ref::<Error>() {
            return detail.0.downcast_ref::<Denial>().cloned();
        }
        // std::io::Error::source skips the wrapped error itself.
        error = if let Some(io) = error.downcast_ref::<std::io::Error>() {
            io.get_ref()?
        } else {
            error.source()?
        };
    }
}

#[derive(Debug)]
pub(super) struct Verifier {
    strict: Arc<WebPkiServerVerifier>,
    allowed: Option<Denial>,
}

impl Verifier {
    pub(super) fn new(roots: Arc<RootCertStore>, allowed: Option<Denial>) -> Result<Self, String> {
        let strict = WebPkiServerVerifier::builder(roots)
            .build()
            .map_err(|_| "Cannot load TLS roots")?;
        Ok(Self { strict, allowed })
    }
}

impl ServerCertVerifier for Verifier {
    fn verify_server_cert(
        &self,
        leaf: &CertificateDer<'_>,
        chain: &[CertificateDer<'_>],
        name: &ServerName<'_>,
        ocsp: &[u8],
        now: UnixTime,
    ) -> Result<ServerCertVerified, Error> {
        let result = self.strict.verify_server_cert(leaf, chain, name, ocsp, now);
        let Err(Error::InvalidCertificate(error)) = &result else {
            return result;
        };
        let reason = match error {
            CertificateError::Expired | CertificateError::ExpiredContext { .. } => "expired",
            CertificateError::NotValidYet | CertificateError::NotValidYetContext { .. } => "early",
            CertificateError::NotValidForName | CertificateError::NotValidForNameContext { .. } => {
                "mismatch"
            }
            CertificateError::Revoked => "revoked",
            _ => "invalid",
        };
        let refused = Denial {
            name: name.to_owned(),
            fingerprint: Sha256::digest(leaf.as_ref()).into(),
            reason,
        };
        if self.allowed.as_ref() == Some(&refused) {
            return Ok(ServerCertVerified::assertion());
        }
        Err(Error::Other(OtherError(Arc::new(refused))))
    }

    fn verify_tls12_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        sig: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, Error> {
        self.strict.verify_tls12_signature(message, cert, sig)
    }
    fn verify_tls13_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        sig: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, Error> {
        self.strict.verify_tls13_signature(message, cert, sig)
    }
    fn supported_verify_schemes(&self) -> Vec<SignatureScheme> {
        self.strict.supported_verify_schemes()
    }
}

type Prompts = Channel<Value>;
struct Prompt {
    channel: Prompts,
    id: String,
    origin: String,
    refused: Denial,
    decision: watch::Sender<Option<bool>>,
}
impl Drop for Prompt {
    fn drop(&mut self) {
        let _ = self.channel.send(json!({"id": self.id, "closed": true}));
    }
}

#[derive(Default)]
struct State {
    channel: Option<Prompts>,
    pending: Vec<Weak<Prompt>>,
    approved: HashMap<String, Arc<Clients>>,
    next: u64,
}

#[derive(Default)]
pub(super) struct Exceptions(Mutex<State>);

impl Exceptions {
    pub(super) fn register(&self, channel: Prompts) -> Result<(), String> {
        let mut state = self.0.lock().map_err(|_| "Unavailable")?;
        for entry in state.pending.drain(..).filter_map(|weak| weak.upgrade()) {
            entry.decision.send_replace(Some(false));
        }
        state.channel = Some(channel);
        Ok(())
    }

    pub(super) fn answer(&self, id: &str, allow: bool) -> Result<(), String> {
        let state = self.0.lock().map_err(|_| "Unavailable")?;
        let prompt = state
            .pending
            .iter()
            .filter_map(Weak::upgrade)
            .find(|p| p.id == id)
            .ok_or("Expired certificate prompt")?;
        prompt.decision.send_if_modified(|answer| {
            if answer.is_some() {
                return false;
            }
            *answer = Some(allow);
            true
        });
        Ok(())
    }

    pub(super) fn clients(&self, origin: &str) -> Option<Arc<Clients>> {
        self.0.lock().ok()?.approved.get(origin).cloned()
    }

    pub(super) async fn review(
        &self,
        url: &reqwest::Url,
        error: &reqwest::Error,
    ) -> Result<Arc<Clients>, String> {
        if !error.is_connect() || url.scheme() != "https" {
            return Err("Connection failed".into());
        }
        let refused = denial(error).ok_or("Connection failed")?;
        let host = url.host_str().ok_or("Missing server name")?;
        let name = ServerName::try_from(host.trim_matches(['[', ']']))
            .map_err(|_| "Invalid server name")?;
        if refused.name != name {
            return Err("Server name changed".into());
        }
        let origin = url.origin().ascii_serialization();
        let prompt = {
            let mut state = self.0.lock().map_err(|_| "Unavailable")?;
            if let Some(entry) = state.approved.get(&origin)
                && entry.allowed.as_ref() == Some(&refused)
            {
                return Ok(entry.clone());
            }
            state.pending.retain(|entry| entry.strong_count() > 0);
            let existing = state
                .pending
                .iter()
                .filter_map(Weak::upgrade)
                .find(|p| p.origin == origin && p.refused == refused);
            if let Some(entry) = existing {
                entry
            } else {
                if state.pending.len() >= 16 {
                    return Err("Too many certificate prompts".into());
                }
                let channel = state
                    .channel
                    .clone()
                    .ok_or("Certificate review unavailable")?;
                state.next += 1;
                let id = state.next.to_string();
                let fingerprint = refused
                    .fingerprint
                    .iter()
                    .map(|b| format!("{b:02X}"))
                    .collect::<Vec<_>>()
                    .join(":");
                channel
                    .send(
                        json!({ "id": id, "host": format!("{}:{}", host, url.port().unwrap_or(443)),
                    "reason": refused.reason, "fingerprint": fingerprint }),
                    )
                    .map_err(|_| "Certificate review unavailable")?;
                let entry = Arc::new(Prompt {
                    channel,
                    id,
                    origin,
                    refused,
                    decision: watch::channel(None).0,
                });
                state.pending.push(Arc::downgrade(&entry));
                entry
            }
        };
        let mut answer = prompt.decision.subscribe();
        let allowed =
            tokio::time::timeout(Duration::from_secs(180), answer.wait_for(Option::is_some))
                .await
                .ok()
                .and_then(Result::ok)
                .and_then(|value| *value);
        if allowed != Some(true) {
            return Err("Certificate rejected".into());
        }
        let mut state = self.0.lock().map_err(|_| "Unavailable")?;
        let approved = state.approved.entry(prompt.origin.clone()).or_default();
        if approved.allowed.as_ref() != Some(&prompt.refused) {
            *approved = Arc::new(Clients {
                allowed: Some(prompt.refused.clone()),
                ..Default::default()
            });
        }
        Ok(approved.clone())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[cfg(target_os = "linux")]
    #[test]
    fn a_cancelled_review_closes_its_prompt_and_a_new_request_can_review_before_posting() {
        use rustls::{
            ServerConfig, ServerConnection, StreamOwned,
            pki_types::{PrivateKeyDer, pem::PemObject},
        };
        use std::{
            io::{Read, Write},
            net::TcpListener,
            process::Command,
            thread,
        };

        let directory = std::env::temp_dir().join(format!("mm-cert-{}", std::process::id()));
        std::fs::create_dir(&directory).unwrap();
        let key = directory.join("key.pem");
        let crt = directory.join("server.pem");
        assert!(
            Command::new("openssl")
                .args([
                    "req",
                    "-x509",
                    "-nodes",
                    "-newkey",
                    "ec",
                    "-pkeyopt",
                    "ec_paramgen_curve:prime256v1",
                    "-subj",
                    "/CN=localhost",
                    "-keyout"
                ])
                .arg(&key)
                .arg("-out")
                .arg(&crt)
                .status()
                .unwrap()
                .success()
        );
        let config = ServerConfig::builder()
            .with_no_client_auth()
            .with_single_cert(
                vec![CertificateDer::from_pem_file(&crt).unwrap()],
                PrivateKeyDer::from_pem_file(&key).unwrap(),
            )
            .unwrap();
        std::fs::remove_file(key).unwrap();
        std::fs::remove_file(crt).unwrap();
        std::fs::remove_dir(directory).unwrap();
        let socket = TcpListener::bind("127.0.0.1:0").unwrap();
        let address = socket.local_addr().unwrap();
        let server = thread::spawn(move || {
            let config = Arc::new(config);
            for attempt in 0..4 {
                let stream = socket.accept().unwrap().0;
                stream
                    .set_read_timeout(Some(Duration::from_secs(8)))
                    .unwrap();
                let mut stream =
                    StreamOwned::new(ServerConnection::new(config.clone()).unwrap(), stream);
                let mut method = [0; 5];
                let read = stream.read_exact(&mut method);
                if attempt < 2 {
                    assert!(read.is_err());
                    continue;
                }
                read.unwrap();
                assert_eq!(&method, b"POST ");
                let mut bytes = Vec::new();
                while !bytes.ends_with(b"\r\n\r\n") {
                    let mut byte = [0];
                    stream.read_exact(&mut byte).unwrap();
                    bytes.push(byte[0]);
                }
                stream
                    .write_all(b"HTTP/1.1 204 No Content\r\nConnection: close\r\n\r\n")
                    .unwrap();
                stream.flush().unwrap();
            }
        });
        const CANCELLED: &str = "64e7fa58-f417-46c5-a116-3c72a63c2931";
        let http = Arc::new(super::super::LibraryHttp::default());
        let (tx, rx) = std::sync::mpsc::channel();
        http.exceptions
            .register(Channel::new(move |message| {
                if let tauri::ipc::InvokeResponseBody::Json(payload) = message {
                    let event: Value = serde_json::from_str(&payload).unwrap();
                    let _ = tx.send(event);
                }
                Ok(())
            }))
            .unwrap();
        let responder = http.clone();
        let user = thread::spawn(move || {
            let first = rx.recv_timeout(Duration::from_secs(15)).unwrap();
            assert_eq!(first["host"], address.to_string());
            responder.cancel(CANCELLED.into()).unwrap();
            let closed = rx.recv_timeout(Duration::from_secs(5)).unwrap();
            assert_eq!(closed["id"], first["id"]);
            assert_eq!(closed["closed"], true);
            assert!(
                responder
                    .exceptions
                    .answer(first["id"].as_str().unwrap(), true)
                    .is_err()
            );
            let event = rx.recv_timeout(Duration::from_secs(15)).unwrap();
            assert_ne!(event["id"], first["id"]);
            assert_eq!(event["host"], address.to_string());
            assert_eq!(event["fingerprint"].as_str().unwrap().len(), 95);
            assert!(!event.to_string().contains("secret"));
            responder
                .exceptions
                .answer(event["id"].as_str().unwrap(), true)
                .unwrap();
        });
        tauri::async_runtime::block_on(async {
            let request = http
                .client()
                .unwrap()
                .post(format!("https://{address}/?secret"));
            let cancelled = http
                .cancellable(Some(CANCELLED.into()), http.send(request, false))
                .await;
            assert_eq!(cancelled.err().as_deref(), Some("aborted"));
            for streaming in [false, true] {
                let request = http
                    .client()
                    .unwrap()
                    .post(format!("https://{address}/?secret"));
                assert_eq!(http.send(request, streaming).await.unwrap().status(), 204);
            }
        });
        user.join().unwrap();
        server.join().unwrap();
    }

    #[test]
    fn only_a_structured_tls_failure_survives_the_io_chain() {
        let detail = Denial {
            name: ServerName::try_from("server.example").unwrap(),
            fingerprint: [3; 32],
            reason: "expired",
        };
        let error = std::io::Error::other(std::io::Error::new(
            std::io::ErrorKind::InvalidData,
            Error::Other(OtherError(Arc::new(detail.clone()))),
        ));
        assert_eq!(denial(&error), Some(detail));
        assert_eq!(denial(&std::io::Error::other("expired certificate")), None);
    }

    #[test]
    fn different_ports_never_share_exception_clients() {
        let exceptions = Exceptions::default();
        exceptions
            .0
            .lock()
            .unwrap()
            .approved
            .insert("https://server.example".into(), Arc::default());
        let clients = |url: &str| {
            exceptions.clients(
                &reqwest::Url::parse(url)
                    .unwrap()
                    .origin()
                    .ascii_serialization(),
            )
        };
        assert!(clients("https://server.example:443/a").is_some());
        assert!(clients("https://server.example:8443/").is_none());
        assert!(clients("https://another.example/").is_none());
    }
}
