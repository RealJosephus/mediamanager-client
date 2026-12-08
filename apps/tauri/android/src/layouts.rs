use super::checked;
use jni::JNIEnv;
use jni::objects::{JClass, JString};
use jni::sys::jstring;
use mediamanager_storage::{HeadsetLayout, MediaStore};
use std::path::Path;
use std::sync::{Mutex, OnceLock};

struct CachedStore {
    path: String,
    store: MediaStore,
}

fn with_store<T>(
    path_str: &str,
    action: impl FnOnce(&MediaStore) -> Result<T, String>,
) -> Result<T, String> {
    static CACHE: OnceLock<Mutex<Option<CachedStore>>> = OnceLock::new();
    let mutex = CACHE.get_or_init(|| Mutex::new(None));
    let mut guard = mutex
        .lock()
        .map_err(|_| "The layout storage lock is poisoned".to_owned())?;
    let needs_open = guard.as_ref().is_none_or(|cached| cached.path != path_str);
    if needs_open {
        let path = Path::new(path_str);
        std::fs::create_dir_all(
            path.parent()
                .ok_or("Missing application database directory")?,
        )
        .map_err(|e| e.to_string())?;
        let store = MediaStore::open(path).map_err(|e| e.to_string())?;
        *guard = Some(CachedStore {
            path: path_str.to_owned(),
            store,
        });
    }
    action(&guard.as_ref().unwrap().store)
}

fn read_args(
    env: &mut JNIEnv,
    path: JString,
    document: JString,
) -> Result<(String, String), String> {
    let path: String = env.get_string(&path).map_err(|e| e.to_string())?.into();
    let document: String = env.get_string(&document).map_err(|e| e.to_string())?.into();
    Ok((path, document))
}

#[unsafe(no_mangle)]
pub extern "system" fn Java_dev_mediamanager_playback_HeadsetLayouts_read(
    mut env: JNIEnv,
    _: JClass,
    path: JString,
    document: JString,
) -> jstring {
    let result = (|| {
        let (path_str, key) = read_args(&mut env, path, document)?;
        let layout = with_store(&path_str, |store| {
            store.headset_layout(&key).map_err(|e| e.to_string())
        })?;
        let json = serde_json::to_string(&layout).map_err(|e| e.to_string())?;
        env.new_string(json)
            .map(|v| v.into_raw())
            .map_err(|e| e.to_string())
    })();
    checked(&mut env, result)
}

#[unsafe(no_mangle)]
pub extern "system" fn Java_dev_mediamanager_playback_HeadsetLayouts_write(
    mut env: JNIEnv,
    _: JClass,
    path: JString,
    document: JString,
    json: JString,
) {
    let result = (|| {
        let (path_str, key) = read_args(&mut env, path, document)?;
        let json: String = env.get_string(&json).map_err(|e| e.to_string())?.into();
        let layout: Option<HeadsetLayout> =
            serde_json::from_str(&json).map_err(|e| e.to_string())?;
        with_store(&path_str, |store| {
            store
                .set_headset_layout(&key, layout.as_ref())
                .map_err(|e| e.to_string())
        })
    })();
    checked(&mut env, result);
}
