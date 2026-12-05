use super::checked;
use jni::JNIEnv;
use jni::objects::{JClass, JString};
use jni::sys::jstring;
use mediamanager_storage::{HeadsetLayout, MediaStore};
use std::path::Path;

fn open(
    env: &mut JNIEnv,
    path: JString,
    document: JString,
) -> Result<(MediaStore, String), String> {
    let path: String = env.get_string(&path).map_err(|e| e.to_string())?.into();
    let document: String = env.get_string(&document).map_err(|e| e.to_string())?.into();
    let path = Path::new(&path);
    std::fs::create_dir_all(
        path.parent()
            .ok_or("Missing application database directory")?,
    )
    .map_err(|e| e.to_string())?;
    Ok((MediaStore::open(path).map_err(|e| e.to_string())?, document))
}

#[unsafe(no_mangle)]
pub extern "system" fn Java_dev_mediamanager_playback_HeadsetLayouts_read(
    mut env: JNIEnv,
    _: JClass,
    path: JString,
    document: JString,
) -> jstring {
    let result = (|| {
        let (store, key) = open(&mut env, path, document)?;
        let layout = store.headset_layout(&key).map_err(|e| e.to_string())?;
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
        let (store, key) = open(&mut env, path, document)?;
        let json: String = env.get_string(&json).map_err(|e| e.to_string())?.into();
        let layout: Option<HeadsetLayout> =
            serde_json::from_str(&json).map_err(|e| e.to_string())?;
        store
            .set_headset_layout(&key, layout.as_ref())
            .map_err(|e| e.to_string())
    })();
    checked(&mut env, result);
}
