use super::{LibraryStorageRequest, MediaStore};
use std::sync::Mutex;
use tauri::{Manager, Runtime, Webview};

#[derive(Default)]
pub struct LibraryDatabase(Mutex<Option<MediaStore>>);

impl LibraryDatabase {
    pub async fn execute<R: Runtime>(
        webview: Webview<R>,
        request: LibraryStorageRequest,
    ) -> Result<serde_json::Value, String> {
        Self::with_store(webview, move |store| {
            store
                .library_storage(request)
                .map_err(|error| error.to_string())
        })
        .await
    }

    pub async fn with_store<R: Runtime, T: Send + 'static>(
        webview: Webview<R>,
        operation: impl FnOnce(&mut MediaStore) -> Result<T, String> + Send + 'static,
    ) -> Result<T, String> {
        tauri::async_runtime::spawn_blocking(move || Self::with_store_sync(&webview, operation))
            .await
            .map_err(|error| error.to_string())?
    }

    pub fn with_store_sync<R: Runtime, T>(
        webview: &Webview<R>,
        operation: impl FnOnce(&mut MediaStore) -> Result<T, String>,
    ) -> Result<T, String> {
        if webview.label() != "player" {
            return Err("The library database is available in the player window".into());
        }
        let application = webview.app_handle().clone();
        let database = application.state::<Self>();
        let mut store = database
            .0
            .lock()
            .map_err(|_| "Library database lock failed")?;
        if store.is_none() {
            let directory = application
                .path()
                .app_data_dir()
                .map_err(|error| error.to_string())?;
            std::fs::create_dir_all(&directory).map_err(|error| error.to_string())?;
            *store = Some(
                MediaStore::open(&directory.join("library.sqlite3"))
                    .map_err(|error| error.to_string())?,
            );
        }
        operation(store.as_mut().expect("the library database is open"))
    }
}
