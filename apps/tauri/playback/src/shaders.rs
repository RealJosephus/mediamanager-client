use super::{NativePlayer, check, mpv};
use std::{ffi::CString, path::Path};

const ASSETS: &[(&str, &str, &[u8])] = include!(concat!(env!("OUT_DIR"), "/video_shaders.rs"));

impl<S> NativePlayer<S> {
    pub fn shader_adapter(&self) -> Option<String> {
        #[cfg(any(windows, target_os = "linux", target_os = "macos"))]
        {
            return self.shader_adapter.borrow().clone();
        }
        #[cfg(not(any(windows, target_os = "linux", target_os = "macos")))]
        {
            None
        }
    }

    // mpv exposes current-vo but no property for the chosen GPU. Its D3D11,
    // Vulkan and GL backends report the actual device during VO initialization.
    #[cfg(any(windows, target_os = "linux", target_os = "macos"))]
    pub(super) fn read_shader_adapter(&self, event: &mpv::mpv_event) {
        if self.shader_adapter.borrow().is_some() {
            return;
        }
        if event.event_id == mpv::mpv_event_id_MPV_EVENT_LOG_MESSAGE {
            let log = unsafe { &*event.data.cast::<mpv::mpv_event_log_message>() };
            let prefix = unsafe { std::ffi::CStr::from_ptr(log.prefix) }.to_bytes();
            if !prefix.starts_with(b"vo/gpu-next") {
                return;
            }
            let text = unsafe { std::ffi::CStr::from_ptr(log.text) }.to_string_lossy();
            let Some(name) = text.lines().find_map(|s| {
                s.trim()
                    .strip_prefix("Device Name:")
                    .or_else(|| s.trim().strip_prefix("Device name:"))
                    .or_else(|| s.trim().strip_prefix("GL_RENDERER="))
                    .or_else(|| s.trim().strip_prefix("GL_RENDERER:"))
            }) else {
                return;
            };
            self.shader_adapter
                .replace(Some(name.trim().trim_matches('\'').to_owned()));
        } else if event.event_id == mpv::mpv_event_id_MPV_EVENT_PLAYBACK_RESTART {
            self.shader_adapter.replace(Some(String::new()));
        } else {
            return;
        }
        // Verbose VO discovery is done. Keep FFmpeg warnings for later
        // stream opens on this same player, including after local playback.
        unsafe {
            mpv::mpv_request_log_messages(self.core.as_ptr(), c"warn".as_ptr());
        }
    }

    pub fn video_shader_available(&self) -> bool {
        self.shader_frame_ready.get()
            && self.property(c"current-vo").as_deref() == Some("gpu-next")
            && matches!(
                self.property(c"video-params/gamma").as_deref(),
                Some(
                    "bt.1886"
                        | "srgb"
                        | "gamma1.8"
                        | "gamma2.0"
                        | "gamma2.2"
                        | "gamma2.4"
                        | "gamma2.6"
                        | "gamma2.8"
                        | "bt.709"
                )
            )
    }

    pub fn set_video_shaders(
        &self,
        revision: u64,
        selection: &str,
        cache: &Path,
    ) -> Result<(), String> {
        #[derive(serde::Deserialize)]
        #[serde(rename_all = "camelCase", deny_unknown_fields)]
        struct Selection {
            plugin_id: String,
            assets: Vec<String>,
        }
        if selection.len() > 16384 {
            return Err("Invalid shader selection".into());
        }
        let Selection { plugin_id, assets } =
            serde_json::from_str(selection).map_err(|e| e.to_string())?;
        self.drain_events();
        if revision == 0 || self.track_revision.get() != revision {
            return Err("The selected video has changed".into());
        }
        if assets.is_empty() {
            return self.clear_video_shaders();
        }
        if assets.len() > 16 || !self.video_shader_available() {
            return Err("Video shaders require an SDR GPU video surface".into());
        }
        let mut files = self.shader_files.borrow_mut();
        if files.is_none() {
            std::fs::create_dir_all(cache).map_err(|e| e.to_string())?;
            *files = Some(
                tempfile::Builder::new()
                    .prefix("video-shaders-")
                    .tempdir_in(cache)
                    .map_err(|e| e.to_string())?,
            );
        }
        let dir = files.as_ref().unwrap();
        let mut paths = Vec::new();
        for name in assets {
            let (index, (_, _, bytes)) = ASSETS
                .iter()
                .enumerate()
                .find(|(_, (id, asset, _))| *id == plugin_id && *asset == name)
                .ok_or("Undeclared video shader asset")?;
            let path = dir.path().join(format!("{index}.glsl"));
            if !path.exists() {
                let mut file =
                    tempfile::NamedTempFile::new_in(dir.path()).map_err(|e| e.to_string())?;
                std::io::Write::write_all(&mut file, bytes).map_err(|e| e.to_string())?;
                file.persist(&path).map_err(|e| e.to_string())?;
            }
            paths.push(
                CString::new(path.to_str().ok_or("Invalid shader path")?)
                    .map_err(|e| e.to_string())?,
            );
        }
        self.write_shader_list(&paths)?;
        self.shaders_active.set(true);
        Ok(())
    }

    pub(super) fn clear_video_shaders(&self) -> Result<(), String> {
        if self.shaders_active.get() {
            self.write_shader_list(&[])?;
            self.shaders_active.set(false);
        }
        Ok(())
    }

    fn write_shader_list(&self, paths: &[CString]) -> Result<(), String> {
        // MPV_FORMAT_NODE_ARRAY preserves literal drive letters, colons, spaces
        // and non-ASCII paths. File-local options are reset by mpv on replacement.
        let mut values: Vec<_> = paths
            .iter()
            .map(|p| mpv::mpv_node {
                format: mpv::mpv_format_MPV_FORMAT_STRING,
                u: mpv::mpv_node__bindgen_ty_1 {
                    string: p.as_ptr().cast_mut(),
                },
            })
            .collect();
        let mut list = mpv::mpv_node_list {
            num: values.len() as i32,
            values: values.as_mut_ptr(),
            keys: std::ptr::null_mut(),
        };
        let mut node = mpv::mpv_node {
            format: mpv::mpv_format_MPV_FORMAT_NODE_ARRAY,
            u: mpv::mpv_node__bindgen_ty_1 { list: &mut list },
        };
        check(unsafe {
            mpv::mpv_set_property(
                self.core.as_ptr(),
                c"file-local-options/glsl-shaders".as_ptr(),
                mpv::mpv_format_MPV_FORMAT_NODE,
                (&mut node as *mut mpv::mpv_node).cast(),
            )
        })
    }
}
