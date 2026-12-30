use super::{library_http::LibraryHttp, network::media_url};
use mediamanager_plugin_policy::download::{
    decimal, original_field, partial_range, valid_body, valid_range_fields, valid_version,
    validator,
};
use mediamanager_storage::{
    LibraryDatabase as Database, MediaStore,
    offline::{DownloadIntent, DownloadKey, InterruptDownload, Transfer},
};
use reqwest::header::{self, HeaderMap, HeaderName, HeaderValue};
use serde::Deserialize;
use serde_json::Value;
use std::collections::{BTreeMap, HashMap};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime};
use tauri::{
    Manager, Webview,
    async_runtime::{self, JoinHandle},
};
use tokio::sync::watch;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Source {
    url: String,
    headers: BTreeMap<String, String>,
    #[serde(rename = "rangeHeaders")]
    range_headers: Option<BTreeMap<String, String>>,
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
    ResumeSource {
        key: DownloadKey,
        expected: String,
    },
    Start {
        key: DownloadKey,
        intent: DownloadIntent,
        source: Source,
    },
    Wait {
        owner: String,
    },
    Pause {
        key: DownloadKey,
        expected: String,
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
        expected: Option<String>,
    },
    SavePosition {
        key: DownloadKey,
        expected: String,
        position: f64,
        duration: f64,
        ended: bool,
    },
}

struct ActiveTransfer {
    slot: String,
    handle: JoinHandle<()>,
    completion: watch::Receiver<()>,
}

#[derive(Default)]
pub struct Transfers(Mutex<HashMap<String, ActiveTransfer>>);

impl Transfers {
    pub fn disconnect(&self, slot: &str) {
        if let Ok(mut active) = self.0.lock() {
            active.retain(|_, job| {
                if job.slot == slot {
                    job.handle.abort();
                    return false;
                }
                true
            });
        }
    }

    fn interrupt(&self, owner: &str) {
        if let Ok(mut active) = self.0.lock()
            && let Some(job) = active.remove(owner)
        {
            job.handle.abort();
        }
    }

    async fn wait(&self, owner: &str) -> Result<(), String> {
        let pending = self
            .0
            .lock()
            .map_err(|_| "request")?
            .get(owner)
            .map(|job| job.completion.clone());
        if let Some(mut pending) = pending {
            // Dropping the task closes the channel on success, failure and cancellation.
            let _ = pending.changed().await;
        }
        Ok(())
    }

    fn launch(&self, webview: Webview, task: Transfer, source: Source) -> Result<String, String> {
        let owner = task.owner().to_owned();
        let slot = task.key.slot_id.clone();
        let mut active = self.0.lock().map_err(|_| "request")?;
        let (sender, completion) = watch::channel(());
        let handle = async_runtime::spawn(async move {
            let _lifetime = sender;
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
        active.insert(
            owner.clone(),
            ActiveTransfer {
                slot,
                handle,
                completion,
            },
        );
        Ok(owner)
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
        Request::ResumeSource { key, expected } => {
            return Database::with_store(webview, move |store| {
                store
                    .resume_download_source(&key, &expected)
                    .map(Value::String)
            })
            .await;
        }
        Request::Start {
            key,
            intent,
            source,
        } => {
            if let Some(task) = Database::with_store(webview.clone(), move |store| {
                store.claim_download(key, intent)
            })
            .await?
            {
                let owner = webview
                    .state::<Transfers>()
                    .launch(webview.clone(), task, source)?;
                return Ok(Value::String(owner));
            }
        }
        Request::Wait { owner } => webview.state::<Transfers>().wait(&owner).await?,
        Request::PauseAccount { slot_id } => {
            webview.state::<Transfers>().disconnect(&slot_id);
            Database::with_store(webview, move |store| store.pause_downloads(&slot_id)).await?;
        }
        Request::Open { key, expected } => {
            return Database::with_store(webview, move |store| {
                store.review_download(&key, expected.as_deref())
            })
            .await;
        }
        Request::SavePosition {
            key,
            expected,
            position,
            duration,
            ended,
        } => {
            let now = SystemTime::now()
                .duration_since(SystemTime::UNIX_EPOCH)
                .map_err(|_| "request")?
                .as_millis() as i64;
            return Database::with_store(webview, move |store| {
                store.save_download_position(&key, &expected, position, duration, ended, now)
            })
            .await;
        }
        operation => {
            let (key, expected, action) = match operation {
                Request::Pause { key, expected } => (key, expected, InterruptDownload::Pause),
                Request::Remove { key, expected } => (key, expected, InterruptDownload::Remove),
                _ => return Err("request".into()),
            };
            let owner = Database::with_store(webview.clone(), move |store| {
                store.interrupt_download(&key, &expected, action)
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
        receive(webview, task, source).await?;
        checkpoint(webview, task, MediaStore::store_download).await?;
    }
    checkpoint(webview, task, MediaStore::prepare_download).await
}

fn field(headers: &HeaderMap, name: HeaderName) -> Result<Option<&str>, String> {
    if headers.get_all(&name).iter().count() > 1 {
        return Err("response".into());
    }
    headers
        .get(name)
        .map(|value| value.to_str().map_err(|_| "response".into()))
        .transpose()
}

async fn receive(webview: &Webview, task: &Arc<Transfer>, source: Source) -> Result<(), String> {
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
    let mut fields = Vec::new();
    if let Some(names) = source.range_headers {
        if !valid_range_fields(&names) {
            return Err("forbidden".into());
        }
        for (key, name) in names {
            fields.push((
                key,
                HeaderName::from_bytes(name.as_bytes()).map_err(|_| "forbidden")?,
            ));
        }
    }

    // The network cursor can run ahead of the durable checkpoint. Coalesce
    // short 206 responses without persisting an offset before its bytes.
    const CHUNK: usize = 2 * 1024 * 1024;
    let mut buffer = Vec::new();
    let mut first = true;
    let mut last = Instant::now();
    let mut offset = task.bytes;
    let mut total = task.total;
    let mut resume = task.validator.as_deref().filter(|_| offset > 0);
    let mut pinned_date = task.modified.clone();
    let mut begun = false;
    loop {
        let mut request = client.get(url.clone()).headers(headers.clone());
        if let Some(tag) = resume {
            request = request
                .header(header::RANGE, format!("bytes={offset}-"))
                .header(header::IF_RANGE, tag);
        }
        let mut response = http.send(request, true).await.map_err(|_| "request")?;
        let status = response.status().as_u16();
        if matches!(status, 400 | 401 | 403) {
            return Err("forbidden".into());
        }
        if resume.is_some() && matches!(status, 412 | 416) {
            resume = None;
            continue;
        }
        let reply = response.headers();
        let append = status == 206 && resume.is_some();
        if (!append && (status != 200 || reply.contains_key(header::CONTENT_RANGE)))
            || !valid_body(
                field(reply, header::CONTENT_TYPE)?,
                field(reply, header::CONTENT_ENCODING)?,
            )
        {
            return Err("response".into());
        }
        for (key, name) in &fields {
            let values = reply.get_all(name);
            let mut values = values.iter();
            if let Some(value) = values.next() {
                if values.next().is_some() || !original_field(key, value.as_bytes()) {
                    return Err("response".into());
                }
            }
        }
        let etag = field(reply, header::ETAG)?;
        let modified = field(reply, header::LAST_MODIFIED)?;
        if !valid_version(etag, modified) {
            return Err("response".into());
        }
        let tag = validator(etag, modified, field(reply, header::DATE)?);
        let length = field(reply, header::CONTENT_LENGTH)?
            .map(|value| decimal(value).ok_or("response"))
            .transpose()?;
        let end = if append {
            let range = field(reply, header::CONTENT_RANGE)?
                .and_then(|value| partial_range(value, offset, total));
            let Some((end, size)) = range.filter(|(end, _)| {
                tag.as_deref() == resume
                    && (pinned_date.is_none() || pinned_date.as_deref() == modified)
                    && length.is_none_or(|len| *end - offset == len)
            }) else {
                // A stale validator or mismatched range permits one fresh GET.
                resume = None;
                continue;
            };
            total = Some(size);
            Some(end)
        } else {
            // A server can switch to 200 even after several valid ranges.
            // Replace both the buffered tail and the persisted prefix.
            buffer.clear();
            first = true;
            offset = 0;
            total = length;
            length
        };
        pinned_date = modified.map(str::to_owned);
        // Headers alone cannot replace a durable partial download. A full
        // response can be empty or fail before its first writable chunk.
        let mut pending_start = (!begun || !append).then_some((total, tag));
        while let Some(bytes) = response.chunk().await.map_err(|_| "request")? {
            if bytes.is_empty() {
                continue;
            }
            offset = offset.checked_add(bytes.len() as u64).ok_or("response")?;
            if end.is_some_and(|limit| offset > limit) {
                return Err("response".into());
            }
            // A later transport error or surplus chunk must not leave the
            // durable cursor at the start of the next range.
            let at_end = end == Some(offset);
            if at_end {
                while let Some(tail) = response.chunk().await.map_err(|_| "request")? {
                    if !tail.is_empty() {
                        return Err("response".into());
                    }
                }
            }
            if let Some((size, validator)) = pending_start.take() {
                checkpoint(webview, task, move |store, task| {
                    store.begin_response(task, append, size, validator)
                })
                .await?;
                begun = true;
            }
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
                    let modified = pinned_date.clone();
                    checkpoint(webview, task, move |store, task| {
                        store.append_download(task, &chunk, modified.as_deref())
                    })
                    .await?;
                    first = false;
                    last = Instant::now();
                }
            }
            if at_end {
                break;
            }
        }
        if offset == 0 || end.is_some_and(|limit| offset != limit) {
            return Err("response".into());
        }
        if !append || total == Some(offset) {
            break;
        }
    }
    if !buffer.is_empty() {
        checkpoint(webview, task, move |store, task| {
            store.append_download(task, &buffer, pinned_date.as_deref())
        })
        .await?;
    }
    Ok(())
}
