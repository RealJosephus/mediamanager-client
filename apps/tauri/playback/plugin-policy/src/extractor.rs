//! Desktop media metadata service. The operator owns the executable mapping.
//! A provider can supply a single authorized URL and receive a JSON object.
use super::{POLICIES, authorize};
use serde_json::Value;
use std::{
    collections::HashMap,
    env,
    io::Read,
    path::{Path, PathBuf},
    process::{Child, Command, Stdio},
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, Ordering},
        mpsc,
    },
    thread,
    time::{Duration, Instant},
};
use url::Url;

const LIMIT: u64 = 8 * 1024 * 1024;
const DEADLINE: Duration = Duration::from_secs(45);
type Active = Arc<Mutex<HashMap<String, Arc<AtomicBool>>>>;

#[derive(Default)]
pub struct Extractors {
    programs: HashMap<String, PathBuf>,
    active: Active,
}

fn executable(path: &Path) -> bool {
    if !path.is_absolute() || !path.is_file() {
        return false;
    }
    #[cfg(windows)]
    {
        path.extension()
            .and_then(|s| s.to_str())
            .is_some_and(|s| s.eq_ignore_ascii_case("exe"))
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        path.metadata()
            .is_ok_and(|m| m.permissions().mode() & 0o111 != 0)
    }
}

impl Extractors {
    pub fn from_environment() -> Self {
        let config = env::var("MM_MEDIA_EXTRACTORS").unwrap_or_default();
        let mut programs: HashMap<String, PathBuf> =
            serde_json::from_str(&config).unwrap_or_default();
        programs.retain(|id, path| {
            POLICIES.iter().any(|p| p.id == id && p.sidecar) && executable(path)
        });
        Self {
            programs,
            ..Self::default()
        }
    }

    pub fn available(&self) -> Vec<String> {
        self.programs.keys().cloned().collect()
    }

    pub fn cancel(&self, id: &str) {
        if let Ok(active) = self.active.lock() {
            if let Some(flag) = active.get(id) {
                flag.store(true, Ordering::Release);
            }
        }
    }

    pub fn begin(
        &self,
        id: String,
        plugin: &str,
        base: &str,
        address: &str,
    ) -> Result<Extraction, &'static str> {
        let program = self.programs.get(plugin).ok_or("forbidden")?;
        if id.len() != 36
            || !id.bytes().all(|c| c.is_ascii_hexdigit() || c == b'-')
            || address.len() > 8192
        {
            return Err("request");
        }
        let url = Url::parse(address).map_err(|_| "address")?;
        let permitted = if base.is_empty() {
            let origin = url.origin().ascii_serialization();
            super::valid(&url)
                && url.scheme() == "https"
                && POLICIES
                    .iter()
                    .any(|p| p.id == plugin && p.sidecar && p.origins.contains(&origin.as_str()))
        } else {
            let base = Url::parse(base).map_err(|_| "address")?;
            authorize(plugin, &base, &url).is_some_and(|p| p.sidecar)
        };
        if !permitted {
            return Err("forbidden");
        }
        let mut active = self.active.lock().map_err(|_| "closed")?;
        if active.len() >= 4 || active.contains_key(&id) {
            return Err("busy");
        }
        let cancelled = Arc::new(AtomicBool::new(false));
        active.insert(id.clone(), cancelled.clone());
        Ok(Extraction {
            id,
            program: program.clone(),
            url,
            active: self.active.clone(),
            cancelled,
        })
    }
}

pub struct Extraction {
    id: String,
    program: PathBuf,
    url: Url,
    active: Active,
    cancelled: Arc<AtomicBool>,
}

impl Drop for Extraction {
    fn drop(&mut self) {
        if let Ok(mut active) = self.active.lock() {
            active.remove(&self.id);
        }
    }
}

struct Process(Child);
impl Drop for Process {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

impl Extraction {
    pub fn run(self) -> Result<Value, &'static str> {
        if self.cancelled.load(Ordering::Acquire) {
            return Err("aborted");
        }
        let mut command = Command::new(&self.program);
        command
            .env_clear()
            .current_dir(self.program.parent().ok_or("unsupported")?)
            .stdin(Stdio::null())
            .stderr(Stdio::null())
            .stdout(Stdio::piped())
            .args([
                "--ignore-config",
                "--no-plugin-dirs",
                "--no-js-runtimes",
                "--no-remote-components",
                "--no-cache-dir",
                "--no-playlist",
                "--playlist-items",
                "1",
                "--no-warnings",
                "--socket-timeout",
                "8",
                "--retries",
                "1",
                "--simulate",
                "--skip-download",
                "--dump-single-json",
                "--",
            ])
            .arg(self.url.as_str());
        // Retain only the interpreter search path, system and temporary directories.
        for key in ["PATH", "SystemRoot", "WINDIR", "TMP", "TEMP", "TMPDIR"] {
            if let Some(value) = env::var_os(key) {
                command.env(key, value);
            }
        }
        command.env("PYTHONUTF8", "1");
        // A provider controls only the authorized lookup URL. The host gives
        // the trusted process a revocable relay instead of an upstream secret.
        let route = mediamanager_outbound::ExtractionProxy::new()?;
        route.configure(&mut command);
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            command.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
        }
        let mut child = Process(command.spawn().map_err(|_| "unsupported")?);
        let mut output = child.0.stdout.take().ok_or("response")?.take(LIMIT + 1);
        let (send, receive) = mpsc::sync_channel(1);
        thread::Builder::new()
            .name("media-description".into())
            .spawn(move || {
                let mut bytes = Vec::new();
                let result = output.read_to_end(&mut bytes).map(|_| bytes);
                let _ = send.send(result);
            })
            .map_err(|_| "request")?;
        let start = Instant::now();
        let mut bytes = None;
        loop {
            if self.cancelled.load(Ordering::Acquire) {
                return Err("aborted");
            }
            if start.elapsed() >= DEADLINE {
                return Err("timeout");
            }
            if bytes.is_none() {
                match receive.recv_timeout(Duration::from_millis(25)) {
                    Ok(Ok(data)) if data.len() as u64 <= LIMIT => bytes = Some(data),
                    Err(mpsc::RecvTimeoutError::Timeout) => continue,
                    _ => return Err("response"),
                }
            }
            if let Some(status) = child.0.try_wait().map_err(|_| "response")? {
                if !status.success() {
                    return Err("response");
                }
                let value: Value = serde_json::from_slice(bytes.as_deref().ok_or("response")?)
                    .map_err(|_| "response")?;
                if !value.is_object() || contains_proxy(&value, &route) {
                    return Err("response");
                }
                return Ok(value);
            }
            thread::sleep(Duration::from_millis(25));
        }
    }
}

fn contains_proxy(value: &Value, route: &mediamanager_outbound::ExtractionProxy) -> bool {
    match value {
        Value::String(text) => route.present_in(text),
        Value::Object(map) => map
            .iter()
            .any(|(key, value)| route.present_in(key) || contains_proxy(value, route)),
        Value::Array(values) => values.iter().any(|value| contains_proxy(value, route)),
        _ => false,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn job(program: PathBuf, address: &str) -> Extraction {
        let id = String::from("fixture");
        let cancelled = Arc::new(AtomicBool::new(false));
        let active = Arc::new(Mutex::new(HashMap::from([(id.clone(), cancelled.clone())])));
        Extraction {
            id,
            program,
            active,
            cancelled,
            url: Url::parse(address).unwrap(),
        }
    }

    #[test]
    fn only_approved_extractor_packages_can_acquire_a_slot() {
        let mut registry = Extractors::default();
        let path = env::current_exe().unwrap();
        assert!(executable(&path));
        assert!(!executable(Path::new("program")));
        registry
            .programs
            .insert("unregistered".into(), path.clone());
        let target = "https://media.example/video";
        assert!(
            registry
                .begin("0".repeat(36), "unregistered", target, target)
                .is_err()
        );
        let pending = job(path, target);
        registry.active = pending.active.clone();
        registry.cancel(&pending.id);
        assert_eq!(pending.run(), Err("aborted"));
        assert!(registry.active.lock().unwrap().is_empty());
    }

    #[cfg(unix)]
    #[test]
    fn bounded_json_and_process_cancellation() {
        use std::{fs, os::unix::fs::PermissionsExt};
        let path = env::temp_dir().join(format!("mm-media-executable-{}", std::process::id()));
        let mut file = fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&path)
            .unwrap();
        use std::io::Write;
        file.write_all(
            br#"#!/bin/sh
for last; do :; done
case "$last" in
  */error) exit 1 ;;
  */expose) printf '{"nested":[{"endpoint":"%s"}]}' "$https_proxy" ;;
  */route) test "$http_proxy" = "$https_proxy" && test "$https_proxy" = "$all_proxy" || exit 1
    case "$http_proxy" in
      http://mediamanager:*@127.0.0.1:*) echo '{"private":true}' ;;
      *) exit 1 ;;
    esac ;;
  */wait) exec sleep 60 ;;
  */big) exec head -c 9000000 /dev/zero ;;
  */invalid) echo '[]' ;;
  *) printf '{"url":"%s","count":%d}' "$last" "$#" ;;
esac
"#,
        )
        .unwrap();
        drop(file);
        fs::set_permissions(&path, fs::Permissions::from_mode(0o700)).unwrap();
        let address = "https://media.example/video?item=a&clip=b";
        let result = job(path.clone(), address).run().unwrap();
        assert_eq!(result["url"], address);
        let route = job(path.clone(), "https://media.example/route")
            .run()
            .unwrap();
        assert_eq!(route["private"], true);
        for name in ["invalid", "error", "big", "expose"] {
            assert_eq!(
                job(path.clone(), &format!("https://media.example/{name}")).run(),
                Err("response")
            );
        }
        let pending = job(path.clone(), "https://media.example/wait");
        let cancelled = pending.cancelled.clone();
        let task = thread::spawn(move || pending.run());
        thread::sleep(Duration::from_millis(100));
        cancelled.store(true, Ordering::Release);
        assert_eq!(task.join().unwrap(), Err("aborted"));
        fs::remove_file(path).unwrap();
    }

    #[cfg(feature = "extractor-integration")]
    #[test]
    fn real_media_extractor_reports_local_formats_without_downloading() {
        let address = env::var("MM_TEST_MEDIA_URL").unwrap();
        let base = Url::parse(&address).unwrap().origin().ascii_serialization();
        let registry = Extractors::from_environment();
        let plugin = "fixture-resolver";
        let provider = env::var("MM_TEST_MEDIA_PROVIDER").unwrap();
        let mut available = registry.available();
        available.sort();
        assert_eq!(available, [plugin, provider.as_str()]);
        let id = "1".repeat(36);
        for (root, target) in [
            ("", address.as_str()),
            (&format!("{base}/another"), address.as_str()),
            (base.as_str(), "https://not-approved.invalid/watch"),
            (base.as_str(), "file:///private"),
        ] {
            assert!(registry.begin(id.clone(), plugin, root, target).is_err());
        }
        let pending = registry.begin(id.clone(), plugin, &base, &address).unwrap();
        assert!(registry.begin(id.clone(), plugin, &base, &address).is_err());
        let result = pending.run().unwrap();
        assert_eq!(result["webpage_url"], address);
        assert!(
            result["url"] == address
                || result["formats"]
                    .as_array()
                    .is_some_and(|formats| formats.iter().any(|format| format["url"] == address))
        );
        assert!(registry.active.lock().unwrap().is_empty());
        let page = env::var("MM_TEST_MEDIA_PAGE").unwrap();
        let video = registry
            .begin("2".repeat(36), &provider, &base, &page)
            .unwrap()
            .run()
            .unwrap();
        assert!(registry.active.lock().unwrap().is_empty());
        std::fs::write(
            env::var("MM_TEST_MEDIA_OUTPUT").unwrap(),
            serde_json::to_vec(&video).unwrap(),
        )
        .unwrap();
    }
}
