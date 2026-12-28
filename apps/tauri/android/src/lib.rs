#![cfg(target_os = "android")]

mod layouts;

use jni::JNIEnv;
use jni::objects::{GlobalRef, JClass, JObject, JString};
use jni::sys::{JNI_TRUE, jboolean, jdouble, jint, jlong, jstring};
use mediamanager_native_playback::{FontLease, NativePlayer, PlaybackOptions, TrackKind};
use std::collections::HashMap;
use std::ffi::c_void;
use std::ptr::{self, NonNull};
use std::sync::{
    Mutex, OnceLock,
    atomic::{AtomicI64, Ordering},
};

#[link(name = "avcodec")]
unsafe extern "C" {
    fn av_jni_set_java_vm(vm: *mut c_void, log_context: *mut c_void) -> jint;
}

#[link(name = "android")]
unsafe extern "C" {
    fn AAssetManager_fromJava(env: *mut jni::sys::JNIEnv, assets: jni::sys::jobject)
    -> *mut c_void;
    fn AAssetManager_open(
        manager: *mut c_void,
        name: *const std::ffi::c_char,
        mode: jint,
    ) -> *mut c_void;
    fn AAsset_getLength64(asset: *mut c_void) -> i64;
    fn AAsset_read(asset: *mut c_void, buffer: *mut c_void, count: usize) -> jint;
    fn AAsset_close(asset: *mut c_void);
}

type Player = NativePlayer<(GlobalRef, Option<GlobalRef>)>;
struct SendPlayer(Player);
// Safety: All access to a Player handle is serialized under the PLAYERS Mutex (H-07).
unsafe impl Send for SendPlayer {}

fn players_map() -> &'static Mutex<HashMap<jlong, SendPlayer>> {
    static PLAYERS: OnceLock<Mutex<HashMap<jlong, SendPlayer>>> = OnceLock::new();
    PLAYERS.get_or_init(|| Mutex::new(HashMap::new()))
}
static NEXT_ID: AtomicI64 = AtomicI64::new(1);

#[unsafe(no_mangle)]
pub extern "system" fn Java_dev_mediamanager_playback_PlaybackSurface_setNetworkProxy(
    mut env: JNIEnv,
    _: JClass,
    settings: JString,
) -> jboolean {
    mediamanager_outbound::android::register(&env);
    let Ok(value) = env.get_string(&settings) else {
        return 0;
    };
    let value = String::from(value);
    if value.is_empty() {
        mediamanager_outbound::block();
        return JNI_TRUE;
    }
    u8::from(mediamanager_outbound::configure_json(&value))
}

#[unsafe(no_mangle)]
pub extern "system" fn Java_dev_mediamanager_playback_PlaybackSurface_networkProxyBridge(
    env: JNIEnv,
    _: JClass,
) -> jstring {
    mediamanager_outbound::android::register(&env);
    env.new_string(mediamanager_outbound::bridge().unwrap_or_default())
        .map_or(ptr::null_mut(), |s| s.into_raw())
}

#[unsafe(no_mangle)]
pub extern "system" fn Java_dev_mediamanager_playback_PlaybackSurface_networkProxyRealm(
    env: JNIEnv,
    _: JClass,
) -> jstring {
    env.new_string(mediamanager_outbound::bridge_realm().unwrap_or_default())
        .map_or(ptr::null_mut(), |s| s.into_raw())
}

#[unsafe(no_mangle)]
pub extern "system" fn Java_dev_mediamanager_playback_PlaybackSurface_networkProxyMode(
    env: JNIEnv,
    _: JClass,
) -> jstring {
    use mediamanager_outbound::Mode;
    let mode = match mediamanager_outbound::current().settings().mode {
        Mode::System => "system",
        Mode::Manual => "manual",
        Mode::Direct => "direct",
    };
    env.new_string(mode)
        .map_or(ptr::null_mut(), |s| s.into_raw())
}

fn with_player<T>(
    id: jlong,
    op: impl FnOnce(&mut Player) -> Result<T, String>,
) -> Result<T, String> {
    let mut players = players_map()
        .lock()
        .map_err(|_| "The playback table is poisoned".to_owned())?;
    op(&mut players.get_mut(&id).ok_or("The video surface is closed")?.0)
}

fn checked<T: Default>(env: &mut JNIEnv, result: Result<T, String>) -> T {
    match result {
        Ok(value) => value,
        Err(message) => {
            // Preserve any existing pending JNI exception instead of double-throwing (L-13).
            if !env.exception_check().unwrap_or(false) {
                let _ = env.throw_new("java/lang/IllegalStateException", message);
            }
            T::default()
        }
    }
}

#[unsafe(no_mangle)]
pub extern "system" fn Java_dev_mediamanager_playback_PlaybackSurface_attach(
    mut env: JNIEnv,
    _: JClass,
    surface: JObject,
    subtitle_surface: JObject,
    software: jboolean,
) -> jlong {
    mediamanager_outbound::android::register(&env);
    let result = (|| {
        let vm = env.get_java_vm().map_err(|e| e.to_string())?;
        if unsafe { av_jni_set_java_vm(vm.get_java_vm_pointer().cast(), ptr::null_mut()) } < 0 {
            return Err("Cannot register the Java VM with FFmpeg".into());
        }
        let owner = env.new_global_ref(surface).map_err(|e| e.to_string())?;
        let reference =
            NonNull::new(owner.as_obj().as_raw().cast()).ok_or("Missing video Surface")?;
        let subtitles = if subtitle_surface.is_null() {
            None
        } else {
            Some(
                env.new_global_ref(subtitle_surface)
                    .map_err(|e| e.to_string())?,
            )
        };
        let subtitle_ref = subtitles
            .as_ref()
            .and_then(|view| NonNull::new(view.as_obj().as_raw().cast()));
        // Both surfaces outlive the VO and decoder threads that use their JNI references.
        let player = unsafe {
            Player::attach_android(
                (owner, subtitles),
                reference,
                subtitle_ref,
                software == JNI_TRUE,
            )?
        };
        let id = NEXT_ID.fetch_add(1, Ordering::Relaxed);
        players_map()
            .lock()
            .map_err(|_| "The playback table is poisoned".to_owned())?
            .insert(id, SendPlayer(player));
        Ok(id)
    })();
    checked(&mut env, result)
}

// AssetManager is thread-safe. Its Java owner must outlive the borrowed NDK pointer.
#[unsafe(no_mangle)]
pub extern "system" fn Java_dev_mediamanager_playback_PlaybackSurface_installMaskAssets(
    env: JNIEnv,
    _: JClass,
    id: jlong,
    assets: JObject,
) {
    let Ok(owner) = env.new_global_ref(&assets) else {
        return;
    };
    let manager =
        unsafe { AAssetManager_fromJava(env.get_native_interface(), assets.as_raw()) } as usize;
    if manager == 0 {
        return;
    }
    let _ = with_player(id, |p| {
        p.set_mask_resources(move |name, max| {
            let _keep_alive = &owner;
            let name = std::ffi::CString::new(format!("VideoMasks/{name}")).ok()?;
            unsafe {
                let asset =
                    NonNull::new(AAssetManager_open(manager as *mut c_void, name.as_ptr(), 2))?;
                let read = || {
                    let len = usize::try_from(AAsset_getLength64(asset.as_ptr())).ok()?;
                    if len > max {
                        return None;
                    }
                    let mut data = vec![0u8; len];
                    let mut pos = 0;
                    while pos < len {
                        let count =
                            AAsset_read(asset.as_ptr(), data[pos..].as_mut_ptr().cast(), len - pos);
                        if count <= 0 {
                            return None;
                        }
                        pos += count as usize;
                    }
                    Some(data)
                };
                let data = read();
                AAsset_close(asset.as_ptr());
                data
            }
        });
        Ok(())
    });
}

#[unsafe(no_mangle)]
pub extern "system" fn Java_dev_mediamanager_playback_PlaybackSurface_loadSource(
    mut env: JNIEnv,
    _: JClass,
    id: jlong,
    path: JString,
    position: jdouble,
    paused: jboolean,
    audio: jint,
    subtitle: jint,
    delay_us: jint,
    audio_delay_ms: jdouble,
    subtitle_delay_ms: jdouble,
    protected: jboolean,
    media_referrer: JString,
    source_plugin_id: JString,
    local_recovery: JString,
    rate: jdouble,
    volume: jdouble,
    muted: jboolean,
) {
    if !(0..=1_000_000).contains(&delay_us) {
        return checked(&mut env, Err("Invalid headset presentation delay".into()));
    }
    let referrer = match env.get_string(&media_referrer).map(String::from) {
        Ok(value) => value,
        Err(_) => return checked(&mut env, Err("Invalid media referrer".into())),
    };
    let recovery = match env.get_string(&local_recovery).map(String::from) {
        Ok(value) => value,
        Err(_) => return checked(&mut env, Err("Invalid playback recovery".into())),
    };
    let plugin_id = match env.get_string(&source_plugin_id).map(String::from) {
        Ok(value) => value,
        Err(_) => return checked(&mut env, Err("Invalid source plugin ID".into())),
    };
    let result = env
        .get_string(&path)
        .map(String::from)
        .map_err(|e| e.to_string())
        .and_then(|path| {
            with_player(id, |p| {
                p.open_at_with_options(
                    &path,
                    position,
                    paused == JNI_TRUE,
                    u32::try_from(audio).ok(),
                    u32::try_from(subtitle).ok(),
                    PlaybackOptions {
                        levels: mediamanager_native_playback::PlaybackLevels {
                            rate: Some(rate),
                            volume: Some(volume),
                            muted: Some(muted == JNI_TRUE),
                        },
                        presentation_delay: std::time::Duration::from_micros(delay_us as u64),
                        audio_delay_ms,
                        subtitle_delay_ms,
                        protected: protected == JNI_TRUE,
                        media_referrer: Some(referrer),
                        site_request: None,
                        source_plugin_id: Some(plugin_id),
                        local_recovery: Some(recovery),
                    },
                )
            })
        });
    checked(&mut env, result);
}

#[unsafe(no_mangle)]
pub extern "system" fn Java_dev_mediamanager_playback_PlaybackSurface_pause(
    mut env: JNIEnv,
    _: JClass,
    id: jlong,
    paused: jboolean,
) {
    checked(
        &mut env,
        with_player(id, |p| p.set_paused(paused == JNI_TRUE)),
    );
}

#[unsafe(no_mangle)]
pub extern "system" fn Java_dev_mediamanager_playback_PlaybackSurface_seekTo(
    mut env: JNIEnv,
    _: JClass,
    id: jlong,
    seconds: jdouble,
) {
    checked(&mut env, with_player(id, |p| p.seek(seconds)));
}

#[unsafe(no_mangle)]
pub extern "system" fn Java_dev_mediamanager_playback_PlaybackSurface_seekOnTrack(
    mut env: JNIEnv,
    _: JClass,
    id: jlong,
    revision: jlong,
    seconds: jdouble,
) -> jboolean {
    let result = with_player(id, |p| p.seek_on_track(revision as u64, seconds));
    jboolean::from(checked(&mut env, result))
}

#[unsafe(no_mangle)]
pub extern "system" fn Java_dev_mediamanager_playback_PlaybackSurface_position(
    mut env: JNIEnv,
    _: JClass,
    id: jlong,
) -> jdouble {
    let result = with_player(id, |p| {
        let state = p.status();
        // Surface replacement can interrupt opening or a seek. Zero is a
        // valid decoder timestamp and must not stand in for a missing clock.
        Ok(if state.buffering || state.track_revision == 0 {
            f64::NAN
        } else {
            state.position.unwrap_or(f64::NAN)
        })
    });
    checked(&mut env, result)
}

#[unsafe(no_mangle)]
pub extern "system" fn Java_dev_mediamanager_playback_PlaybackSurface_audioPts(
    mut env: JNIEnv,
    _: JClass,
    id: jlong,
) -> jdouble {
    checked(
        &mut env,
        with_player(id, |p| Ok(p.audio_pts().unwrap_or(f64::NAN))),
    )
}

#[unsafe(no_mangle)]
pub extern "system" fn Java_dev_mediamanager_playback_PlaybackSurface_resize(
    mut env: JNIEnv,
    _: JClass,
    id: jlong,
    width: jint,
    height: jint,
) {
    checked(
        &mut env,
        with_player(id, |p| p.resize_android(width, height)),
    );
}

#[unsafe(no_mangle)]
pub extern "system" fn Java_dev_mediamanager_playback_PlaybackSurface_headsetSurface(
    mut env: JNIEnv,
    _: JClass,
    id: jlong,
    width: jint,
    height: jint,
) {
    checked(
        &mut env,
        with_player(id, |p| p.configure_headset_surface(width, height)),
    );
}

#[unsafe(no_mangle)]
pub extern "system" fn Java_dev_mediamanager_playback_PlaybackSurface_spatialSubtitles(
    mut env: JNIEnv,
    _: JClass,
    id: jlong,
    track: jint,
    width: jint,
    height: jint,
) {
    checked(
        &mut env,
        with_player(id, |p| p.configure_spatial_subtitles(track, width, height)),
    );
}

#[unsafe(no_mangle)]
pub extern "system" fn Java_dev_mediamanager_playback_PlaybackSurface_headsetToneMap(
    mut env: JNIEnv,
    _: JClass,
    id: jlong,
    dolby_vision: jboolean,
) {
    checked(
        &mut env,
        with_player(id, |p| p.map_headset_hdr(dolby_vision == JNI_TRUE)),
    );
}

#[unsafe(no_mangle)]
pub extern "system" fn Java_dev_mediamanager_playback_PlaybackSurface_hevcStereo(
    mut env: JNIEnv,
    _: JClass,
    id: jlong,
) {
    checked(&mut env, with_player(id, |p| p.enable_hevc_stereo()));
}

#[unsafe(no_mangle)]
pub extern "system" fn Java_dev_mediamanager_playback_PlaybackSurface_mvcStereo(
    mut env: JNIEnv,
    _: JClass,
    id: jlong,
) {
    checked(&mut env, with_player(id, |p| p.enable_mvc_stereo()));
}

#[unsafe(no_mangle)]
pub extern "system" fn Java_dev_mediamanager_playback_PlaybackSurface_audioOutput(
    mut env: JNIEnv,
    _: JClass,
    id: jlong,
    use_aaudio: jboolean,
    codecs: JString,
) {
    let result = env
        .get_string(&codecs)
        .map(String::from)
        .map_err(|e| e.to_string())
        .and_then(|codecs| {
            with_player(id, |p| {
                p.set_android_audio_output(use_aaudio == JNI_TRUE, &codecs)
            })
        });
    checked(&mut env, result)
}

#[unsafe(no_mangle)]
pub extern "system" fn Java_dev_mediamanager_playback_PlaybackSurface_videoOutput(
    mut env: JNIEnv,
    _: JClass,
    id: jlong,
    direct: jboolean,
) {
    checked(
        &mut env,
        with_player(id, |p| p.set_android_video_output(direct == JNI_TRUE)),
    );
}

#[unsafe(no_mangle)]
pub extern "system" fn Java_dev_mediamanager_playback_PlaybackSurface_info(
    env: JNIEnv,
    _: JClass,
    id: jlong,
) -> jstring {
    playback_json(env, id, false, |p| serde_json::to_string(&p.statistics()))
}

#[unsafe(no_mangle)]
pub extern "system" fn Java_dev_mediamanager_playback_PlaybackSurface_trackList(
    env: JNIEnv,
    _: JClass,
    id: jlong,
) -> jstring {
    playback_json(env, id, false, |p| serde_json::to_string(&p.tracks()))
}

#[unsafe(no_mangle)]
pub extern "system" fn Java_dev_mediamanager_playback_PlaybackSurface_updateMask(
    mut env: JNIEnv,
    _: JClass,
    id: jlong,
    revision: jlong,
    update: JString,
) {
    let result = (|| {
        let data: String = env.get_string(&update).map_err(|e| e.to_string())?.into();
        let rev = u64::try_from(revision).map_err(|_| "Invalid revision")?;
        with_player(id, |p| p.update_foreground_mask(rev, &data))
    })();
    checked(&mut env, result);
}

#[unsafe(no_mangle)]
pub extern "system" fn Java_dev_mediamanager_playback_PlaybackSurface_applyShaders(
    mut env: JNIEnv,
    _: JClass,
    id: jlong,
    revision: jlong,
    selection: JString,
    cache: JString,
) {
    let result = (|| {
        let selection: String = env
            .get_string(&selection)
            .map_err(|e| e.to_string())?
            .into();
        let path: String = env.get_string(&cache).map_err(|e| e.to_string())?.into();
        let rev = u64::try_from(revision).map_err(|_| "Invalid revision")?;
        with_player(id, |p| {
            p.set_video_shaders(rev, &selection, std::path::Path::new(&path))
        })
    })();
    checked(&mut env, result);
}

#[unsafe(no_mangle)]
pub extern "system" fn Java_dev_mediamanager_playback_PlaybackSurface_chooseRendition(
    mut env: JNIEnv,
    _: JClass,
    id: jlong,
    revision: jlong,
    track: jint,
) {
    checked(
        &mut env,
        (|| {
            let revision = u64::try_from(revision).map_err(|_| "Invalid track revision")?;
            let target = u32::try_from(track).map_err(|_| "Invalid rendition")?;
            with_player(id, |p| p.select_rendition(revision, target))
        })(),
    );
}

#[unsafe(no_mangle)]
pub extern "system" fn Java_dev_mediamanager_playback_PlaybackSurface_chooseTrack(
    mut env: JNIEnv,
    _: JClass,
    id: jlong,
    revision: jlong,
    subtitle: jboolean,
    track: jint,
) {
    let kind = if subtitle == JNI_TRUE {
        TrackKind::Subtitle
    } else {
        TrackKind::Audio
    };
    checked(
        &mut env,
        (|| {
            let rev = u64::try_from(revision).map_err(|_| "Invalid track revision".to_owned())?;
            let track_id =
                u32::try_from(track).map_err(|_| "Invalid track identifier".to_owned())?;
            with_player(id, |p| p.select_track(rev, kind, track_id))
        })(),
    );
}

#[unsafe(no_mangle)]
pub extern "system" fn Java_dev_mediamanager_playback_PlaybackSurface_adjustLevel(
    mut env: JNIEnv,
    _: JClass,
    id: jlong,
    revision: jlong,
    key: JString,
    value: jdouble,
) {
    let result = env
        .get_string(&key)
        .map(String::from)
        .map_err(|error| error.to_string())
        .and_then(|key| with_player(id, |p| p.set_playback_level(revision as u64, &key, value)));
    checked(&mut env, result);
}

#[unsafe(no_mangle)]
pub extern "system" fn Java_dev_mediamanager_playback_PlaybackSurface_delayTrack(
    mut env: JNIEnv,
    _: JClass,
    id: jlong,
    revision: jlong,
    subtitle: jboolean,
    milliseconds: jdouble,
) {
    let kind = if subtitle == JNI_TRUE {
        TrackKind::Subtitle
    } else {
        TrackKind::Audio
    };
    checked(
        &mut env,
        with_player(id, |p| {
            p.set_track_delay(revision as u64, kind, milliseconds)
        }),
    );
}

#[unsafe(no_mangle)]
pub extern "system" fn Java_dev_mediamanager_playback_PlaybackSurface_setCertificateAuthorities(
    mut env: JNIEnv,
    _: JClass,
    id: jlong,
    path: JString,
) {
    let result = env
        .get_string(&path)
        .map_err(|error| error.to_string())
        .and_then(|path| {
            let path: String = path.into();
            with_player(id, |p| p.set_tls_ca_file(&path))
        });
    checked(&mut env, result);
}

fn font_leases() -> &'static Mutex<HashMap<String, FontLease>> {
    static RETAINED: OnceLock<Mutex<HashMap<String, FontLease>>> = OnceLock::new();
    RETAINED.get_or_init(Default::default)
}

#[unsafe(no_mangle)]
pub extern "system" fn Java_dev_mediamanager_playback_PlaybackSurface_retainFonts(
    env: JNIEnv,
    _: JClass,
    id: jlong,
    revision: jlong,
) -> jstring {
    let Ok(Some(fonts)) = with_player(id, |p| Ok(p.retain_subtitle_fonts(revision as u64))) else {
        return ptr::null_mut();
    };
    let key = fonts.key().to_owned();
    let Ok(value) = env.new_string(&key) else {
        return ptr::null_mut();
    };
    let Ok(mut leases) = font_leases().lock() else {
        return ptr::null_mut();
    };
    if leases.contains_key(&key) {
        return ptr::null_mut();
    }
    leases.insert(key, fonts);
    value.into_raw()
}

#[unsafe(no_mangle)]
pub extern "system" fn Java_dev_mediamanager_playback_PlaybackSurface_releaseFonts(
    mut env: JNIEnv,
    _: JClass,
    key: JString,
) {
    if let Ok(value) = env.get_string(&key) {
        let name: String = value.into();
        if let Ok(mut leases) = font_leases().lock() {
            leases.remove(&name);
        }
    }
}

#[unsafe(no_mangle)]
pub extern "system" fn Java_dev_mediamanager_playback_PlaybackSurface_useFonts(
    mut env: JNIEnv,
    _: JClass,
    id: jlong,
    revision: jlong,
    cache: JString,
    key: JString,
) {
    let Ok(value) = env.get_string(&cache) else {
        return;
    };
    let path: String = value.into();
    let Ok(value) = env.get_string(&key) else {
        return;
    };
    let name: String = value.into();
    // Missing or evicted optional resources must not close immersive playback.
    let _ = with_player(id, |p| {
        p.use_leased_fonts(revision as u64, std::path::Path::new(&path), &name)
    });
}

#[unsafe(no_mangle)]
pub extern "system" fn Java_dev_mediamanager_playback_PlaybackSurface_controlSubtitlesIn(
    mut env: JNIEnv,
    _: JClass,
    id: jlong,
    revision: jlong,
    request: JString,
    cache: JString,
) -> jint {
    let result = (|| {
        let request: String = env.get_string(&request).map_err(|e| e.to_string())?.into();
        let cache: String = env.get_string(&cache).map_err(|e| e.to_string())?.into();
        with_player(id, |p| {
            p.subtitle_control_in(revision as u64, &request, std::path::Path::new(&cache))
        })
    })();
    checked(&mut env, result.map(|track| track as jint))
}

#[unsafe(no_mangle)]
pub extern "system" fn Java_dev_mediamanager_playback_PlaybackSurface_addRemoteSubtitle(
    mut env: JNIEnv,
    _: JClass,
    id: jlong,
    revision: jlong,
    source: JString,
    title: JString,
    language: JString,
) -> jint {
    let result = (|| {
        let source: String = env
            .get_string(&source)
            .map_err(|error| error.to_string())?
            .into();
        let title: String = env
            .get_string(&title)
            .map_err(|error| error.to_string())?
            .into();
        let language: String = env
            .get_string(&language)
            .map_err(|error| error.to_string())?
            .into();
        with_player(id, |p| {
            p.load_subtitle(revision as u64, &source, &title, &language)
        })
    })();
    checked(&mut env, result.map(|track| track as jint))
}

#[unsafe(no_mangle)]
pub extern "system" fn Java_dev_mediamanager_playback_PlaybackSurface_libraryVideo(
    mut env: JNIEnv,
    _: JClass,
    id: jlong,
    revision: jlong,
    url: JString,
) {
    let result = (|| {
        let url: String = env.get_string(&url).map_err(|e| e.to_string())?.into();
        with_player(id, |p| p.select_library_video(revision as u64, &url))
    })();
    checked(&mut env, result);
}

#[unsafe(no_mangle)]
pub extern "system" fn Java_dev_mediamanager_playback_PlaybackSurface_musicQueue(
    mut env: JNIEnv,
    _: JClass,
    id: jlong,
    revision: jlong,
    url: JString,
    gain_db: f64,
    source_plugin_id: JString,
) {
    let result = (|| {
        let url: String = env.get_string(&url).map_err(|e| e.to_string())?.into();
        let plugin_id: String = env
            .get_string(&source_plugin_id)
            .map_err(|e| e.to_string())?
            .into();
        with_player(id, |p| {
            p.queue_music(revision as u64, &url, gain_db, &plugin_id)
        })
    })();
    checked(&mut env, result);
}

#[unsafe(no_mangle)]
pub extern "system" fn Java_dev_mediamanager_playback_PlaybackSurface_libraryAudio(
    mut env: JNIEnv,
    _: JClass,
    id: jlong,
    revision: jlong,
    url: JString,
) -> jstring {
    let result = (|| {
        let url: String = env.get_string(&url).map_err(|e| e.to_string())?.into();
        let reply = with_player(id, |p| p.load_library_audio(revision as u64, &url))?;
        env.new_string(reply)
            .map(|s| s.into_raw())
            .map_err(|e| e.to_string())
    })();
    checked(&mut env, result)
}

#[unsafe(no_mangle)]
pub extern "system" fn Java_dev_mediamanager_playback_PlaybackSurface_filterRequest(
    env: JNIEnv,
    _: JClass,
    id: jlong,
    revision: jlong,
    request: JString,
) -> jstring {
    playback_request(env, id, revision, request, false)
}

#[unsafe(no_mangle)]
pub extern "system" fn Java_dev_mediamanager_playback_PlaybackSurface_previewRequest(
    env: JNIEnv,
    _: JClass,
    id: jlong,
    revision: jlong,
    request: JString,
) -> jstring {
    playback_request(env, id, revision, request, true)
}

fn playback_request(
    mut env: JNIEnv,
    id: jlong,
    revision: jlong,
    request: JString,
    preview: bool,
) -> jstring {
    let result = (|| {
        let request: String = env.get_string(&request).map_err(|e| e.to_string())?.into();
        let reply = with_player(id, |p| {
            if preview {
                p.timeline_preview(revision as u64, &request)
            } else {
                p.playback_filter(revision as u64, &request)
            }
        })?;
        env.new_string(reply)
            .map(|s| s.into_raw())
            .map_err(|e| e.to_string())
    })();
    checked(&mut env, result)
}

#[unsafe(no_mangle)]
pub extern "system" fn Java_dev_mediamanager_playback_PlaybackSurface_snapshot(
    env: JNIEnv,
    _: JClass,
    id: jlong,
) -> jstring {
    playback_json(env, id, true, |p| {
        let state = p.status();
        serde_json::to_string(&serde_json::json!({
            "trackRevision": state.track_revision,
            "subtitleCollision": state.subtitle_collision,
            "subtitleRows": state.subtitle_rows,
            "levels": state.levels,
            "displayAspect": state.display_aspect,
            "musicFrom": state.music_from,
            "videoMaskProviders": state.video_mask_providers,
            "playbackFilters": state.playback_filters,
            "videoShaderAvailable": state.video_shader_available,
            "buffering": state.buffering,
            "time": state.position.filter(|time| time.is_finite() && *time >= 0.0),
            "duration": state.duration.unwrap_or_default(),
            "seekable": state.seekable,
            "paused": state.paused,
            "ended": state.ended,
        }))
    })
}

fn playback_json(
    mut env: JNIEnv,
    id: jlong,
    read_errors: bool,
    snapshot: impl FnOnce(&Player) -> serde_json::Result<String>,
) -> jstring {
    let result = with_player(id, |p| {
        if read_errors {
            if let Some(error) = p.take_error() {
                return Err(error);
            }
        }
        snapshot(p).map_err(|e| e.to_string())
    })
    .and_then(|json| {
        env.new_string(json)
            .map(|s| s.into_raw())
            .map_err(|e| e.to_string())
    });
    checked(&mut env, result)
}

#[unsafe(no_mangle)]
pub extern "system" fn Java_dev_mediamanager_playback_PlaybackSurface_release(
    _: JNIEnv,
    _: JClass,
    id: jlong,
) {
    let removed = players_map()
        .lock()
        .ok()
        .and_then(|mut players| players.remove(&id));
    drop(removed);
}
