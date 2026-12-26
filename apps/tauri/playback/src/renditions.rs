use super::{NativePlayer, PlaybackTrack, TrackKind};
use serde::Serialize;
use serde_json::Value;

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Manifest {
    pub variants: Vec<Variant>,
    pub selected_index: usize,
    pub buffered_seconds: f64,
    pub bits_per_second: u64,
    pub stalled: bool,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Variant {
    pub id: u32,
    pub width: Option<u64>,
    pub height: Option<u64>,
    pub bandwidth: Option<u64>,
    pub frame_rate: Option<f64>,
    pub codec: Option<String>,
}

fn id(track: &Value) -> Option<u32> {
    u32::try_from(track["id"].as_u64()?).ok()
}

fn programs(track: &Value) -> Vec<i64> {
    if let Some(programs) = track["program-ids"].as_array() {
        return programs.iter().filter_map(Value::as_i64).collect();
    }
    track["program-id"]
        .as_i64()
        .into_iter()
        .filter(|v| *v >= 0)
        .collect()
}

fn compatible(track: &Value, video: &Value) -> bool {
    let audio_ids = programs(track);
    let video_ids = programs(video);
    audio_ids.is_empty()
        || video_ids.is_empty()
        || audio_ids.iter().any(|id| video_ids.contains(id))
}

fn video_tracks(tracks: &[Value]) -> Vec<&Value> {
    tracks
        .iter()
        .filter(|track| {
            track["type"] == "video"
                && track["external"] != true
                && track["albumart"] != true
                && track["image"] != true
                && id(track).is_some()
        })
        .collect()
}

fn paired_audio<'a>(tracks: &'a [Value], video: &Value) -> Option<(&'a Value, &'a Value)> {
    let current = tracks
        .iter()
        .find(|track| track["type"] == "audio" && track["selected"] == true)?;
    if current["external"] == true || compatible(current, video) {
        return None;
    }
    // Alternative audio groups may be shared by several video playlists. Only switch muxed audio.
    let next = tracks
        .iter()
        .filter(|track| {
            track["type"] == "audio"
                && track["external"] != true
                && id(track).is_some()
                && compatible(track, video)
        })
        .max_by_key(|track| {
            (
                track["lang"] == current["lang"],
                track["title"] == current["title"],
                track["default"] == true,
            )
        })?;
    Some((current, next))
}

impl<S> NativePlayer<S> {
    fn manifest_tracks(&self) -> Option<Vec<Value>> {
        let format = self.property(c"file-format")?;
        if self.track_revision.get() == 0
            || !format
                .split(',')
                .any(|name| matches!(name, "hls" | "dash" | "applehttp"))
        {
            return None;
        }
        serde_json::from_str(&self.property(c"track-list")?).ok()
    }

    pub(super) fn manifest(&self, entries: &mut Vec<PlaybackTrack>) -> Option<Manifest> {
        let tracks = self.manifest_tracks()?;
        let videos = video_tracks(&tracks);
        if videos.len() < 2 {
            return None;
        }
        let selected_index = videos.iter().position(|track| track["selected"] == true)?;
        let selected = videos[selected_index];
        entries.retain(|entry| {
            entry.kind != TrackKind::Audio
                || tracks.iter().any(|track| {
                    track["type"] == "audio"
                        && id(track) == Some(entry.id)
                        && (track["external"] == true
                            || track["selected"] == true
                            || compatible(track, selected))
                })
        });
        let variants = videos
            .iter()
            .map(|track| Variant {
                id: id(track).expect("filtered track id"),
                width: track["demux-w"].as_u64(),
                height: track["demux-h"].as_u64(),
                frame_rate: track["demux-fps"].as_f64(),
                codec: track["codec"].as_str().map(String::from),
                bandwidth: track["hls-bitrate"]
                    .as_u64()
                    .filter(|rate| *rate > 0)
                    .or_else(|| track["demux-bitrate"].as_u64()),
            })
            .collect();
        Some(Manifest {
            variants,
            selected_index,
            buffered_seconds: self
                .property(c"demuxer-cache-duration")
                .and_then(|v| v.parse::<f64>().ok())
                .filter(|value| value.is_finite() && *value >= 0.0)
                .unwrap_or(0.0),
            bits_per_second: self
                .property(c"cache-speed")
                .and_then(|v| v.parse::<u64>().ok())
                .unwrap_or(0)
                .saturating_mul(8),
            stalled: self.property(c"paused-for-cache").as_deref() == Some("yes"),
        })
    }

    /// Keep the main audio demuxer and its output device running. Load the
    /// replacement before changing vid and retire the old external track last.
    pub fn select_library_video(&self, revision: u64, address: &str) -> Result<(), String> {
        self.drain_events();
        if revision == 0
            || self.track_revision.get() != revision
            || self.property(c"foreground-mask-protected").as_deref() == Some("yes")
        {
            return Err("Video rendition unavailable".into());
        }
        let parse = |text: &str| {
            url::Url::parse(text).ok().filter(|url| {
                matches!(url.scheme(), "https" | "http")
                    && url.has_host()
                    && url.username().is_empty()
                    && url.password().is_none()
                    && url.fragment().is_none()
            })
        };
        let audio = self
            .property(c"path")
            .and_then(|path| parse(&path))
            .ok_or("Missing network audio")?;
        let url = parse(address)
            .filter(|url| {
                url != &audio && (url.scheme() == "https" || url.origin() == audio.origin())
            })
            .ok_or("Invalid video rendition")?;
        let tracks = || -> Result<Vec<Value>, String> {
            serde_json::from_str(&self.property(c"track-list").ok_or("Missing tracks")?)
                .map_err(|_| "Invalid tracks".to_owned())
        };
        let before = tracks()?;
        if !before
            .iter()
            .any(|t| t["type"] == "audio" && t["selected"] == true && t["external"] != true)
            || before
                .iter()
                .any(|t| t["type"] == "video" && t["external"] != true && t["albumart"] != true)
        {
            return Err("An audio-only main resource is required".into());
        }
        let selected = before
            .iter()
            .find(|t| t["type"] == "video" && t["selected"] == true);
        if selected.is_some_and(|t| t["external-filename"] == url.as_str()) {
            return Ok(());
        }
        let previous = selected.and_then(id);
        let anchor = self.paused_anchor();
        self.reset_filter_crop()?;
        self.command(&["video-add", url.as_str(), "auto", "Video"])?;
        let after = tracks()?;
        let added: Vec<_> = after
            .iter()
            .filter(|t| {
                t["type"] == "video"
                    && t["external"] == true
                    && !before
                        .iter()
                        .any(|old| old["type"] == "video" && id(old) == id(t))
            })
            .filter_map(id)
            .collect();
        let change = || -> Result<(), String> {
            let [target] = added.as_slice() else {
                return Err("Expected one video representation".into());
            };
            if self.track_revision.get() != revision {
                return Err("Media changed".into());
            }
            self.command(&["set", "vid", &target.to_string()])?;
            if !tracks()?
                .iter()
                .any(|t| t["type"] == "video" && t["selected"] == true && id(t) == Some(*target))
            {
                return Err("Video selection failed".into());
            }
            if let Some(position) = anchor {
                self.seek(position)?;
            }
            Ok(())
        };
        if let Err(error) = change() {
            if let Some(old) = previous {
                let _ = self.command(&["set", "vid", &old.to_string()]);
            }
            for track in added {
                let _ = self.command(&["video-remove", &track.to_string()]);
            }
            return Err(error);
        }
        if let Some(old) = previous.filter(|_| selected.is_some_and(|t| t["external"] == true)) {
            let _ = self.command(&["video-remove", &old.to_string()]);
        }
        Ok(())
    }

    pub fn select_rendition(&self, revision: u64, target: u32) -> Result<(), String> {
        self.drain_events();
        if revision == 0 || self.track_revision.get() != revision {
            return Err("The selected media has changed".into());
        }
        let tracks = self.manifest_tracks().ok_or("No active manifest")?;
        let videos = video_tracks(&tracks);
        let previous = videos
            .iter()
            .find(|track| track["selected"] == true)
            .and_then(|track| id(track))
            .ok_or("The current video track is unavailable")?;
        let next = videos
            .iter()
            .find(|track| id(track) == Some(target))
            .ok_or("Unknown video rendition")?;
        if previous == target {
            return Ok(());
        }
        let audio = paired_audio(&tracks, next).and_then(|(old, new)| Some((id(old)?, id(new)?)));
        // A zero relative seek after switching can use a later packet from
        // the shared DASH audio cache instead of the picture being replaced.
        let anchor = self.paused_anchor();
        self.reset_filter_crop()?;
        self.command(&["set", "vid", &target.to_string()])?;
        if let Some((_, new)) = audio {
            if let Err(error) = self.command(&["set", "aid", &new.to_string()]) {
                let _ = self.command(&["set", "vid", &previous.to_string()]);
                return Err(error);
            }
        }
        if let Some(position) = anchor {
            if let Err(error) = self.seek(position) {
                let _ = self.command(&["set", "vid", &previous.to_string()]);
                if let Some((old, _)) = audio {
                    let _ = self.command(&["set", "aid", &old.to_string()]);
                }
                return Err(error);
            }
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn quality_changes_respect_audio_groups_and_ignore_artwork() {
        let mut tracks = vec![
            json!({"type":"video", "id":1, "program-ids":[10], "selected":true}),
            json!({"type":"video", "id":2, "program-ids":[22]}),
            json!({"type":"video", "id":3, "albumart":true}),
            json!({"type":"audio", "id":1, "program-ids":[10], "selected":true, "lang":"fr"}),
            json!({"type":"audio", "id":2, "program-ids":[22], "lang":"fr"}),
            json!({"type":"audio", "id":3, "program-ids":[22], "lang":"en", "default":true}),
        ];
        assert_eq!(video_tracks(&tracks).len(), 2);
        assert_eq!(id(paired_audio(&tracks, &tracks[1]).unwrap().1), Some(2));
        tracks[3]["program-ids"] = json!([10, 22]);
        assert!(paired_audio(&tracks, &tracks[1]).is_none());
    }
}
