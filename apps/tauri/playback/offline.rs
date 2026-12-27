use super::{library_http::LibraryHttp, network::media_url};
use mediamanager_plugin_policy::download::{range_total, valid_body, validator};
use mediamanager_storage::{
    LibraryDatabase as Database, MediaStore,
    offline::{DownloadItem, DownloadKey, Transfer},
};
use reqwest::{
    Response,
    header::{self, HeaderMap, HeaderName, HeaderValue},
};
use serde::Deserialize;
use serde_json::Value;
use std::collections::{BTreeMap, HashMap};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime};
use tauri::{
    Manager, Webview,
    async_runtime::{self, JoinHandle},
};

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Source {
    url: String,
    headers: BTreeMap<String, String>,
}

#[derive(Deserialize)]
#[serde(
    tag = "operation",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub enum Request {
    Available,
    List {
        slot_id: String,
    },
    Start {
        key: DownloadKey,
        item: Option<DownloadItem>,
        source: Source,
    },
    Pause {
        key: DownloadKey,
    },
    PauseAccount {
        slot_id: String,
    },
    Remove {
        key: DownloadKey,
        expected: String,
    },
    Open {
        key: DownloadKey,
    },
    SavePosition {
        key: DownloadKey,
        position: f64,
        duration: f64,
        ended: bool,
    },
}

#[derive(Default)]
pub struct Transfers(Mutex<HashMap<String, (String, JoinHandle<()>)>>);

impl Transfers {
    pub fn disconnect(&self, slot: &str) {
        if let Ok(mut active) = self.0.lock() {
            active.retain(|_, (id, handle)| {
                if id == slot {
                    handle.abort();
                    return false;
                }
                true
            });
        }
    }

    fn interrupt(&self, owner: &str) {
        if let Ok(mut active) = self.0.lock()
            && let Some((_, handle)) = active.remove(owner)
        {
            handle.abort();
        }
    }

    fn launch(&self, webview: Webview, task: Transfer, source: Source) -> Result<(), String> {
        let owner = task.owner().to_owned();
        let slot = task.key.slot_id.clone();
        let mut active = self.0.lock().map_err(|_| "request")?;
        let handle = async_runtime::spawn(async move {
            let task = Arc::new(task);
            if let Err(error) = download(&webview, &task, source).await {
                let _ = checkpoint(&webview, &task, move |store, task| {
                    store.fail_download(task, &error)
                })
                .await;
            }
            if let Ok(mut active) = webview.state::<Self>().0.lock() {
                active.remove(task.owner());
            }
        });
        active.insert(owner, (slot, handle));
        Ok(())
    }
}

#[tauri::command]
pub async fn library_offline(webview: Webview, request: Request) -> Result<Value, String> {
    if webview.label() != "player" {
        return Err("forbidden".into());
    }
    match request {
        Request::Available => {
            return Database::with_store(webview, |store| {
                Ok(Value::Bool(store.downloads_available().is_ok()))
            })
            .await;
        }
        Request::List { slot_id } => {
            return Database::with_store(webview, move |store| store.list_downloads(&slot_id))
                .await;
        }
        Request::Start { key, item, source } => {
            if let Some(task) = Database::with_store(webview.clone(), move |store| {
                store.claim_download(key, item)
            })
            .await?
            {
                webview
                    .state::<Transfers>()
                    .launch(webview.clone(), task, source)?;
            }
        }
        Request::PauseAccount { slot_id } => {
            webview.state::<Transfers>().disconnect(&slot_id);
            Database::with_store(webview, move |store| store.pause_downloads(&slot_id)).await?;
        }
        Request::Open { key } => {
            return Database::with_store(webview, move |store| {
                let (_, item) = store.open_download(&key)?;
                serde_json::to_value(item).map_err(|_| "response".into())
            })
            .await;
        }
        Request::SavePosition {
            key,
            position,
            duration,
            ended,
        } => {
            let now = SystemTime::now()
                .duration_since(SystemTime::UNIX_EPOCH)
                .map_err(|_| "request")?
                .as_millis() as i64;
            Database::with_store(webview, move |store| {
                store.save_download_position(&key, position, duration, ended, now)
            })
            .await?;
        }
        operation => {
            let (key, expected) = match operation {
                Request::Pause { key } => (key, None),
                Request::Remove { key, expected } => (key, Some(expected)),
                _ => return Err("request".into()),
            };
            let owner = Database::with_store(webview.clone(), move |store| {
                store.interrupt_download(&key, expected.as_deref())
            })
            .await?;
            if let Some(owner) = owner {
                webview.state::<Transfers>().interrupt(&owner);
            }
        }
    }
    Ok(Value::Null)
}

async fn checkpoint(
    webview: &Webview,
    task: &Arc<Transfer>,
    operation: impl FnOnce(&MediaStore, &Transfer) -> Result<(), String> + Send + 'static,
) -> Result<(), String> {
    let owned = task.clone();
    Database::with_store(webview.clone(), move |store| operation(store, &owned)).await
}

async fn download(webview: &Webview, task: &Arc<Transfer>, source: Source) -> Result<(), String> {
    if !task.stored {
        let mut response = receive(webview, task, source).await?;
        let mut buffer = Vec::new();
        const CHUNK: usize = 2 * 1024 * 1024;
        let mut first = true;
        let mut last = Instant::now();
        while let Some(bytes) = response.chunk().await.map_err(|_| "request")? {
            let mut input = bytes.as_ref();
            while !input.is_empty() {
                let size = input.len().min(CHUNK - buffer.len());
                buffer.extend_from_slice(&input[..size]);
                input = &input[size..];
                if first
                    || buffer.len() == CHUNK
                    || (buffer.len() >= 65536 && last.elapsed() >= Duration::from_secs(1))
                {
                    let chunk = std::mem::take(&mut buffer);
                    checkpoint(webview, task, move |store, task| {
                        store.append_download(task, &chunk)
                    })
                    .await?;
                    first = false;
                    last = Instant::now();
                }
            }
        }
        if !buffer.is_empty() {
            checkpoint(webview, task, move |store, task| {
                store.append_download(task, &buffer)
            })
            .await?;
        }
        checkpoint(webview, task, MediaStore::store_download).await?;
    }
    checkpoint(webview, task, MediaStore::prepare_download).await
}

fn field<'a>(headers: &'a HeaderMap, name: HeaderName) -> Option<&'a str> {
    headers.get(name)?.to_str().ok()
}

async fn receive(
    webview: &Webview,
    task: &Arc<Transfer>,
    source: Source,
) -> Result<Response, String> {
    let base = media_url(&task.base).map_err(|_| "forbidden")?;
    let url = media_url(&source.url).map_err(|_| "forbidden")?;
    let policy =
        mediamanager_plugin_policy::authorize(&task.plugin_id, &base, &url).ok_or("forbidden")?;
    if !policy.allows_download(&base, &url) || source.headers.len() > 42 {
        return Err("forbidden".into());
    }
    let mut headers = HeaderMap::new();
    for (name, value) in source.headers {
        let header = HeaderName::from_bytes(name.as_bytes()).map_err(|_| "forbidden")?;
        if !policy.allows_request(header.as_str())
            || headers.contains_key(&header)
            || matches!(header.as_str(), "range" | "if-range" | "user-agent")
        {
            return Err("forbidden".into());
        }
        let mut value = HeaderValue::from_str(&value).map_err(|_| "forbidden")?;
        value.set_sensitive(true);
        headers.insert(header, value);
    }
    if let Some(agent) = policy.api_user_agent() {
        headers.insert(header::USER_AGENT, HeaderValue::from_static(agent));
    }
    headers.insert(
        header::ACCEPT_ENCODING,
        HeaderValue::from_static("identity"),
    );
    let http = webview.state::<LibraryHttp>();
    let client = http.download_client().map_err(|_| "request")?.clone();
    let mut resume = task.validator.as_deref().filter(|_| task.bytes > 0);
    loop {
        let mut request = client.get(url.clone()).headers(headers.clone());
        if let Some(tag) = resume {
            request = request
                .header(header::RANGE, format!("bytes={}-", task.bytes))
                .header(header::IF_RANGE, tag);
        }
        let response = http.send(request, true).await.map_err(|_| "request")?;
        let status = response.status().as_u16();
        let reply = response.headers();
        let tag = validator(
            field(reply, header::ETAG),
            field(reply, header::LAST_MODIFIED),
            field(reply, header::DATE),
        );
        let range = field(reply, header::CONTENT_RANGE)
            .and_then(|value| range_total(value, task.bytes, task.total));
        if resume.is_some()
            && (matches!(status, 412 | 416)
                || status == 206 && (range.is_none() || tag.as_deref() != resume))
        {
            resume = None;
            continue;
        }
        if matches!(status, 400 | 401 | 403) {
            return Err("forbidden".into());
        }
        let append = status == 206 && resume.is_some();
        if !append && status != 200
            || !append && reply.contains_key(header::CONTENT_RANGE)
            || !valid_body(
                field(reply, header::CONTENT_TYPE),
                field(reply, header::CONTENT_ENCODING),
            )
        {
            return Err("response".into());
        }
        let length = field(reply, header::CONTENT_LENGTH)
            .map(|value| value.parse::<u64>())
            .transpose()
            .map_err(|_| "response")?;
        let total = if append {
            if length.is_some_and(|len| task.bytes.checked_add(len) != range) {
                return Err("response".into());
            }
            range
        } else {
            length
        };
        checkpoint(webview, task, move |store, task| {
            store.begin_response(task, append, total, tag)
        })
        .await?;
        return Ok(response);
    }
}
