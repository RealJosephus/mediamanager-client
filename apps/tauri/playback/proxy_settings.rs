//! This module is included only by the two Tauri hosts. The authority sent
//! to the settings view is never saved in plugin storage or web preferences.
use super::LibraryHttp;
use mediamanager_outbound::{self as outbound, Policy, Settings};
use ring::rand::{SecureRandom, SystemRandom};
use serde::{Deserialize, Serialize};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use tauri::{Manager, Runtime, Webview};
use tokio::sync::Mutex;

const ERROR: &str = "The network proxy settings are unavailable";
const VAULT_ERROR: &str = "The network proxy credential store is unavailable";
static UPDATE: Mutex<()> = Mutex::const_new(());

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Saved {
    settings: Settings,
    credential: Option<String>,
}

fn location<R: Runtime>(app: &impl Manager<R>) -> Result<PathBuf, String> {
    Ok(app
        .path()
        .app_config_dir()
        .map_err(|_| ERROR)?
        .join("outbound-proxy.json"))
}

fn saved(path: &Path) -> Result<Option<Saved>, String> {
    match std::fs::read(path) {
        Ok(bytes) if bytes.len() <= 65536 => serde_json::from_slice(&bytes)
            .map(Some)
            .map_err(|_| ERROR.into()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        _ => Err(ERROR.into()),
    }
}

#[cfg(not(target_os = "android"))]
fn vault(op: &str, id: &str, value: &str) -> Result<String, String> {
    let entry = keyring::Entry::new("dev.mediamanager.outbound", id).map_err(|_| VAULT_ERROR)?;
    match op {
        "read" => entry.get_password().map_err(|_| VAULT_ERROR.into()),
        "write" => entry
            .set_password(value)
            .map(|_| String::new())
            .map_err(|_| VAULT_ERROR.into()),
        "remove" => entry
            .delete_credential()
            .map(|_| String::new())
            .map_err(|_| VAULT_ERROR.into()),
        _ => Err(VAULT_ERROR.into()),
    }
}

#[cfg(target_os = "android")]
fn vault(op: &str, id: &str, value: &str) -> Result<String, String> {
    use jni::{
        JavaVM,
        objects::{JClass, JObject, JString, JValue},
    };
    let context = ndk_context::android_context();
    // SAFETY: Tao installed the activity's global context and VM before
    // running setup. Local references are confined to this JNI frame.
    let vm = unsafe { JavaVM::from_raw(context.vm().cast()) }.map_err(|_| VAULT_ERROR)?;
    let mut env = vm.attach_current_thread().map_err(|_| VAULT_ERROR)?;
    mediamanager_outbound::android::register(&env);
    let response: jni::errors::Result<String> = env.with_local_frame(20, |env| {
        let context = unsafe { JObject::from_raw(context.context().cast()) };
        let loader = env.call_method(&context, "getClassLoader", "()Ljava/lang/ClassLoader;", &[])?.l()?;
        let name = env.new_string("dev.mediamanager.playback.NativeNetworkProxy")?;
        let class = env.call_method(loader, "loadClass", "(Ljava/lang/String;)Ljava/lang/Class;", &[JValue::Object(&name)])?.l()?;
        let op = env.new_string(op)?;
        let key = env.new_string(id)?;
        let input = env.new_string(value)?;
        let result = env.call_static_method(JClass::from(class), "exchange",
            "(Landroid/content/Context;Ljava/lang/String;Ljava/lang/String;Ljava/lang/String;)Ljava/lang/String;",
            &[JValue::Object(&context), JValue::Object(&op), JValue::Object(&key), JValue::Object(&input)])?.l()?;
        Ok(String::from(env.get_string(&JString::from(result))?))
    });
    response.map_err(|_| {
        let _ = env.exception_clear();
        VAULT_ERROR.to_owned()
    })
}

fn block() -> Result<(), String> {
    outbound::block();
    #[cfg(target_os = "android")]
    vault("apply", "", "")?;
    Ok(())
}

fn install(policy: impl Into<Arc<Policy>>) -> Result<(), String> {
    let policy = policy.into();
    if policy.unavailable() {
        return block();
    }
    if !policy.is_system() {
        outbound::bridge()?;
    }
    #[cfg(target_os = "android")]
    {
        // The JVM loads a separate Rust shared object for the player.
        let json = serde_json::to_string(policy.settings()).map_err(|_| ERROR)?;
        vault("apply", "", &json)?;
    }
    outbound::activate(policy);
    Ok(())
}

fn restore(path: &Path) -> Result<(), String> {
    let mut stored = saved(path)?.unwrap_or_else(|| Saved {
        settings: Settings::default(),
        credential: None,
    });
    if let Some(key) = stored.credential {
        let endpoint = vault("read", &key, "")?;
        let url = tauri::Url::parse(&endpoint).map_err(|_| VAULT_ERROR)?;
        if url.origin().ascii_serialization() != stored.settings.url {
            return Err(VAULT_ERROR.into());
        }
        stored.settings.url = endpoint;
    }
    install(Policy::new(stored.settings)?)
}

// Tauri builds configured windows before its application setup hook. A
// startup plugin installs the saved policy before those windows or their IPC.
pub(crate) fn startup<R: Runtime>() -> tauri::plugin::TauriPlugin<R> {
    tauri::plugin::Builder::<R>::new("outbound-network")
        .setup(|app, _| {
            initialize(app)?;
            Ok(())
        })
        .build()
}

fn initialize<R: Runtime>(app: &impl Manager<R>) -> Result<(), String> {
    let path = location(app)?;
    if restore(&path).is_err() {
        // A locked vault must not silently change a private route to direct.
        // Leave the settings view available to retry or replace the profile.
        block()?;
    }
    Ok(())
}

type Vault = fn(&str, &str, &str) -> Result<String, String>;

// Keep both the previous file and its keychain entry intact until every
// browser has accepted the new route. Cancellation and failed persistence
// discard only the new entry. No authority with userinfo goes to disk.
struct Pending {
    path: PathBuf,
    file: Option<tempfile::NamedTempFile>,
    previous: Option<String>,
    unused: Option<String>,
    store: Vault,
}

impl Pending {
    fn prepare(path: PathBuf, policy: &Policy, store: Vault) -> Result<Self, String> {
        let previous = saved(&path).ok().flatten().and_then(|s| s.credential);
        let directory = path.parent().ok_or(ERROR)?;
        std::fs::create_dir_all(directory).map_err(|_| ERROR)?;
        let mut file = tempfile::NamedTempFile::new_in(directory).map_err(|_| ERROR)?;
        let mut pending = Self {
            path,
            previous,
            unused: None,
            file: None,
            store,
        };
        let mut stored = Saved {
            settings: policy.settings().clone(),
            credential: None,
        };
        if !stored.settings.url.is_empty() {
            let url = tauri::Url::parse(&stored.settings.url).map_err(|_| ERROR)?;
            if !url.username().is_empty() {
                let mut random = [0; 16];
                SystemRandom::new()
                    .fill(&mut random)
                    .map_err(|_| VAULT_ERROR)?;
                let id = random
                    .iter()
                    .map(|b| format!("{b:02x}"))
                    .collect::<String>();
                store("write", &id, &stored.settings.url)?;
                pending.unused = Some(id.clone());
                stored.credential = Some(id);
                stored.settings.url = url.origin().ascii_serialization();
            }
        }
        let bytes = serde_json::to_vec(&stored).map_err(|_| ERROR)?;
        file.write_all(&bytes).map_err(|_| ERROR)?;
        file.as_file().sync_all().map_err(|_| ERROR)?;
        pending.file = Some(file);
        Ok(pending)
    }

    fn commit(mut self) -> Result<(), String> {
        self.file
            .take()
            .ok_or(ERROR)?
            .persist(&self.path)
            .map_err(|_| ERROR)?;
        self.unused = self.previous.take();
        Ok(())
    }
}

impl Drop for Pending {
    fn drop(&mut self) {
        if let Some(id) = self.unused.take() {
            let _ = (self.store)("remove", &id, "");
        }
    }
}

async fn blocking<T: Send + 'static>(
    task: impl FnOnce() -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    tauri::async_runtime::spawn_blocking(task)
        .await
        .map_err(|_| ERROR)?
}

async fn refresh(webview: &Webview) -> Result<(), String> {
    webview.state::<LibraryHttp>().sockets.disconnect();
    crate::refresh_web_proxy(webview).await
}

async fn rollback(webview: &Webview, old: Arc<Policy>) {
    if blocking(move || install(old)).await.is_err() || refresh(webview).await.is_err() {
        // The saved configuration still names the previous policy. Fail
        // closed until the platform can restore it, even on a second failure.
        let _ = blocking(block).await;
        let _ = refresh(webview).await;
    }
}

#[tauri::command]
pub(crate) async fn get_network_proxy(webview: Webview) -> Result<Settings, String> {
    if webview.label() != "player" {
        return Err("Invalid window".into());
    }
    let _update = UPDATE.lock().await;
    let old = outbound::current();
    if old.unavailable() {
        let path = location(&webview)?;
        blocking(move || restore(&path)).await?;
        if let Err(error) = refresh(&webview).await {
            rollback(&webview, old).await;
            return Err(error);
        }
    }
    Ok(outbound::current().settings().clone())
}

#[tauri::command]
pub(crate) async fn set_network_proxy(webview: Webview, settings: Settings) -> Result<(), String> {
    if webview.label() != "player" {
        return Err("Invalid window".into());
    }
    let _update = UPDATE.lock().await;
    let old = outbound::current();
    let policy = Policy::new(settings)?;
    let path = location(&webview)?;
    let pending = blocking(move || {
        let pending = Pending::prepare(path, &policy, vault)?;
        install(policy)?;
        Ok(pending)
    })
    .await?;
    let result = match refresh(&webview).await {
        Ok(()) => blocking(move || pending.commit()).await,
        Err(error) => {
            rollback(&webview, old).await;
            let _ = blocking(move || {
                drop(pending);
                Ok(())
            })
            .await;
            return Err(error);
        }
    };
    if result.is_err() {
        rollback(&webview, old).await;
    }
    result
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashMap;
    use std::sync::LazyLock;
    static KEYS: LazyLock<std::sync::Mutex<HashMap<String, String>>> =
        LazyLock::new(Default::default);

    fn fixture(op: &str, key: &str, data: &str) -> Result<String, String> {
        let mut keys = KEYS.lock().unwrap();
        match op {
            "write" => {
                keys.insert(key.to_owned(), data.to_owned());
            }
            "remove" => {
                keys.remove(key).unwrap();
            }
            _ => panic!("Unexpected storage operation"),
        }
        Ok(String::new())
    }

    #[test]
    fn failed_platform_switch_preserves_previous_profile_and_retires_staged_secret() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("proxy.json");
        let sample = |user: &str| {
            Policy::new(Settings {
                mode: outbound::Mode::Manual,
                url: format!("https://{user}:private@proxy.invalid:8443"),
                bypass: ".media.invalid".into(),
            })
            .unwrap()
        };
        let first = Pending::prepare(path.clone(), &sample("primary"), fixture).unwrap();
        assert!(!path.exists());
        first.commit().unwrap();
        let original = std::fs::read_to_string(&path).unwrap();
        assert!(!original.contains("private") && !original.contains("primary"));
        let previous = saved(&path).unwrap().unwrap().credential.unwrap();
        let second = Pending::prepare(path.clone(), &sample("secondary"), fixture).unwrap();
        assert_eq!(KEYS.lock().unwrap().len(), 2);
        drop(second);
        assert_eq!(std::fs::read_to_string(&path).unwrap(), original);
        assert_eq!(KEYS.lock().unwrap().len(), 1);
        assert!(KEYS.lock().unwrap().contains_key(&previous));
        Pending::prepare(
            path.clone(),
            &Policy::new(Settings::default()).unwrap(),
            fixture,
        )
        .unwrap()
        .commit()
        .unwrap();
        assert!(KEYS.lock().unwrap().is_empty());
        assert!(saved(&path).unwrap().unwrap().credential.is_none());
    }
}
