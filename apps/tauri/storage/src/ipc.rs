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
        if webview.label() != "player" {
            return Err("The library database is available in the player window".into());
        }
        let application = webview.app_handle().clone();
        tauri::async_runtime::spawn_blocking(move || {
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
            store
                .as_mut()
                .expect("the library database is open")
                .library_storage(request)
                .map_err(|error| error.to_string())
        })
        .await
        .map_err(|error| error.to_string())?
    }
}
