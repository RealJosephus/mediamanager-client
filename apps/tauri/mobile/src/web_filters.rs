//! Android calls these two JNI functions from WebViewClient. They are never
//! bound to page JavaScript. Match only against the initiating stage's rules.
use super::{Value, Webview, call, json};
use jni::{
    JNIEnv,
    objects::{JObject, JString},
    sys::{jboolean, jlong, jstring},
};
use mediamanager_web_policy::Network;
use std::sync::{Arc, RwLock};

static ENGINE: RwLock<(i64, Option<Arc<Network>>)> = RwLock::new((0, None));

pub(super) fn reset() -> i64 {
    let mut state = ENGINE.write().unwrap_or_else(|e| e.into_inner());
    state.0 = state.0.wrapping_add(1);
    state.1 = None;
    state.0
}

fn rules(owner: i64) -> Option<Arc<Network>> {
    let state = ENGINE.read().ok()?;
    if state.0 == owner {
        state.1.clone()
    } else {
        None
    }
}

pub(super) async fn install(webview: Webview, source: String) -> Result<Value, String> {
    let owner = ENGINE.read().map_err(|_| "Filter engine unavailable")?.0;
    let active = tauri::async_runtime::spawn_blocking(move || Network::compile(source))
        .await
        .map_err(|e| e.to_string())??;
    let count = active.as_ref().map_or(0, |rules| rules.count);
    let previous = {
        let mut state = ENGINE.write().map_err(|_| "Filter engine unavailable")?;
        if state.0 != owner {
            return Err("Web stage closed".into());
        }
        std::mem::replace(&mut state.1, active.map(Arc::new))
    };
    if let Err(error) = call(
        webview,
        "webEngine",
        json!({
            "operation":"refreshFilters", "filterOwner":owner, "enabled":count > 0
        }),
    )
    .await
    {
        if let Ok(mut state) = ENGINE.write()
            && state.0 == owner
        {
            state.1 = previous;
        }
        return Err(error);
    }
    Ok(json!({"ruleCount":count}))
}

fn text(env: &mut JNIEnv<'_>, value: &JString<'_>) -> Option<String> {
    env.get_string(value).ok().map(Into::into)
}

#[unsafe(no_mangle)]
pub extern "system" fn Java_dev_mediamanager_playback_WebStage_blocks(
    mut env: JNIEnv<'_>,
    _stage: JObject<'_>,
    owner: jlong,
    resource: JString<'_>,
    page: JString<'_>,
    kind: JString<'_>,
    method: JString<'_>,
) -> jboolean {
    let Some(engine) = rules(owner) else {
        return 0;
    };
    let (Some(url), Some(source), Some(typ), Some(verb)) = (
        text(&mut env, &resource),
        text(&mut env, &page),
        text(&mut env, &kind),
        text(&mut env, &method),
    ) else {
        return 0;
    };
    u8::from(engine.blocks(&url, &source, &typ, &verb))
}

#[unsafe(no_mangle)]
pub extern "system" fn Java_dev_mediamanager_playback_WebStage_cosmetics(
    mut env: JNIEnv<'_>,
    _stage: JObject<'_>,
    owner: jlong,
    page: JString<'_>,
) -> jstring {
    let script = text(&mut env, &page).and_then(|url| rules(owner)?.cosmetics(&url).ok());
    script
        .and_then(|s| env.new_string(s).ok())
        .map_or(std::ptr::null_mut(), |s| s.into_raw())
}
