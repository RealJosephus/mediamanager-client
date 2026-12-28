use mediamanager_native_playback::{
    NativePlayer, PlaybackOptions, SiteRequest, SubtitleLayout, TrackKind,
};
use std::error::Error;
use std::path::PathBuf;
use std::time::{Duration, Instant};

fn wait(mut ready: impl FnMut() -> bool, description: &str) {
    let start = Instant::now();
    while !ready() {
        assert!(start.elapsed() < Duration::from_secs(10), "{description}");
        std::thread::sleep(Duration::from_millis(10));
    }
}

fn request<S>(
    player: &NativePlayer<S>,
    revision: u64,
    id: u64,
    seconds: f64,
    action: &str,
) -> String {
    let message = serde_json::json!({"id":id,"seconds":seconds,"action":action}).to_string();
    let mut reply = String::new();
    wait(
        || {
            reply = player.timeline_preview(revision, &message).unwrap();
            reply != "pending"
        },
        &format!("Timeline {action} for {seconds}s did not complete"),
    );
    reply
}

fn ready<S>(player: &mut NativePlayer<S>) -> u64 {
    wait(
        || {
            let s = player.status();
            assert_eq!(player.take_error(), None);
            s.track_revision > 0
                && s.paused
                && s.position.is_some_and(|p| p.abs() < 0.1)
                && s.width == Some(320)
                && s.duration.is_some_and(|d| d > 89.0)
        },
        "The preview movie did not pause at the first picture",
    );
    player.status().track_revision
}

pub fn check<S>(player: &mut NativePlayer<S>) -> Result<(), Box<dyn Error>> {
    let root = PathBuf::from(std::env::var("NATIVE_TIMELINE_DIR")?);
    let path = root.join("Scene change.mkv");
    let path = path.to_str().unwrap();
    let url = std::env::var("NATIVE_TIMELINE_URL")?;
    player.open_at(path, 0.0, true)?;
    let first = ready(player);
    let position = player.status().position;
    let cached = request(player, first, 1, 0.0, "cache");
    assert!(
        cached.starts_with("data:image/png;base64,"),
        "First picture: {cached}"
    );
    std::fs::write(root.join("cached.txt"), cached)?;
    let local = request(player, first, 2, 72.25, "cache");
    let local = if local == "probe" {
        request(player, first, 2, 72.25, "probe")
    } else {
        local
    };
    assert!(
        local.starts_with("data:image/png;base64,"),
        "Distant local picture: {local}"
    );
    std::fs::write(root.join("local.txt"), local)?;
    assert_eq!(player.status().position, position);
    assert!(
        player
            .timeline_preview(
                first,
                r#"{"id":1,"seconds":2,"action":"probe","path":"other"}"#
            )
            .is_err()
    );
    player.open_protected_at(path, 0.0, true, None, None)?;
    let protected = ready(player);
    assert_ne!(protected, first);
    assert_eq!(request(player, first, 3, 0.0, "cache"), "empty");
    assert_eq!(request(player, protected, 1, 0.0, "cache"), "empty");
    assert_eq!(request(player, protected, 2, 72.25, "cache"), "empty");

    let saved_route = mediamanager_outbound::current();
    for name in [
        "movie",
        "cancel",
        "slow",
        "changed",
        "limited",
        "etag",
        "missing",
        "duplicates",
        "modified",
        "compact",
        "plain",
        "appeared",
        "ambiguous",
        "subtitles",
        "proxied",
    ] {
        let endpoint = if name == "proxied" {
            // An unresolvable target plus a conflicting environment exclusion
            // proves both the live player and its independent AVIO probe use
            // the new host policy without recreating the player.
            let proxy = mediamanager_outbound::Policy::new(mediamanager_outbound::Settings {
                mode: mediamanager_outbound::Mode::Manual,
                url: url.replacen("http://", "http://timeline:fixture%40host@", 1),
                bypass: String::new(),
            })?;
            mediamanager_outbound::activate(proxy);
            "http://preview.invalid:8400"
        } else {
            &url
        };
        let file = format!("{name}.mkv");
        player.open_at_with_options(
            &format!("{endpoint}/{file}"),
            0.0,
            true,
            None,
            None,
            PlaybackOptions {
                site_request: Some(SiteRequest {
                    page: "https://player.example/film?private=1".parse()?,
                    user_agent: "Timeline Viewer/1.0".into(),
                    language: None,
                    video: None,
                }),
                ..Default::default()
            },
        )?;
        let revision = ready(player);
        let before = player.status().position;
        if name == "subtitles" {
            let pair = |track: u8, data: &str| {
                serde_json::json!({
                    "url": format!("{url}/film.idx?grant=index"),
                    "vobSub": { "url": data, "track": track }
                })
                .to_string()
            };
            let data = format!("{url}/film.sub?grant=data,lang=all");
            for invalid in [
                pair(32, &data),
                pair(0, "file:///test.sub"),
                pair(0, "https://other.invalid/file.sub"),
            ] {
                assert!(player.load_subtitle(revision, &invalid, "", "").is_err());
            }
            let second = player.load_subtitle(revision, &pair(1, &data), "", "")?;
            let selected = |id, language: &str| {
                player.tracks().tracks.into_iter().any(|entry| {
                    entry.kind == TrackKind::Subtitle
                        && entry.id == id
                        && entry.selected
                        && entry.language.as_deref() == Some(language)
                })
            };
            assert!(
                selected(second, "fr"),
                "Expected the second VobSub track, got {:?}",
                player.tracks().tracks
            );
            let first = player.load_subtitle(revision, &pair(0, &data), "", "")?;
            assert_ne!(second, first);
            assert!(selected(first, "en"));
            assert_eq!(player.status().subtitle_rows, 0);
            assert_eq!(player.tracks().subtitle_rows, 0);
            assert_eq!(
                second,
                player.load_subtitle(revision, &pair(1, &data), "", "")?
            );
            assert!(selected(second, "fr"));
            let secondary = |id| {
                player.tracks().tracks.into_iter().any(|entry| {
                    entry.kind == TrackKind::Subtitle
                        && entry.id == id
                        && entry.selected_secondary
                        && !entry.selected
                })
            };
            assert_eq!(
                first,
                player.load_subtitle_for(revision, &pair(0, &data), "", "", true)?
            );
            assert!(selected(second, "fr") && secondary(first));
            assert!(
                player
                    .load_subtitle_for(revision, &pair(32, &data), "", "", true)
                    .is_err()
            );
            assert!(selected(second, "fr") && secondary(first));
            let text = serde_json::json!({ "url": format!("{url}/last.srt?grant=text") });
            let added =
                player.load_subtitle_for(revision, &text.to_string(), "Text", "de", true)?;
            assert!(selected(second, "fr") && secondary(added));
            // The English VobSub and German text both have cues at the start.
            player.select_track(revision, TrackKind::Subtitle, first)?;
            player.set_paused(false)?;
            wait(
                || player.status().subtitle_rows > 0,
                "Dual subtitles did not reserve any screen rows",
            );
            player.set_paused(true)?;
            wait(
                || {
                    let state = player.status();
                    state.paused && state.subtitle_rows == player.tracks().subtitle_rows
                },
                "Track and playback status did not agree on the paused picture",
            );
            let rows = player.status().subtitle_rows;
            assert!((1..(1 << 30)).contains(&rows));
            assert_eq!(serde_json::to_value(player.tracks())?["subtitleRows"], rows);
            player.select_track(revision, TrackKind::Subtitle, second)?;
            let defaults = player.tracks().subtitle_layout;
            let layout = SubtitleLayout {
                mode: "split".into(),
                primary_margin: -5,
                secondary_margin: 8,
                lock: "primary".into(),
            };
            player.set_subtitle_layout(revision, layout.clone())?;
            player.set_track_delay(revision, TrackKind::Subtitle, 275.0)?;
            player.set_track_delay(revision, TrackKind::Secondary, -450.0)?;
            assert!(player.swap_subtitles(0).is_err());
            assert!(
                player
                    .set_subtitle_layout(
                        revision,
                        SubtitleLayout {
                            secondary_margin: 91,
                            ..layout.clone()
                        }
                    )
                    .is_err()
            );
            assert_eq!(player.tracks().subtitle_layout, layout);
            player.swap_subtitles(revision)?;
            assert!(selected(added, "de") && secondary(second));
            let swapped = player.tracks();
            assert_eq!(swapped.subtitle_delay_ms, Some(-450));
            assert_eq!(swapped.secondary_subtitle_delay_ms, Some(275));
            assert_eq!(swapped.subtitle_layout.mode, "split");
            assert_eq!(swapped.subtitle_layout.primary_margin, 8);
            assert_eq!(swapped.subtitle_layout.secondary_margin, -5);
            assert_eq!(swapped.subtitle_layout.lock, "secondary");
            player.select_track(revision, TrackKind::Secondary, added)?;
            assert!(selected(second, "fr") && secondary(added));
            let restored = player.tracks();
            assert_eq!(restored.subtitle_layout, layout);
            assert_eq!(restored.subtitle_delay_ms, Some(275));
            assert_eq!(restored.secondary_subtitle_delay_ms, Some(-450));
            player.set_subtitle_layout(revision, defaults)?;
            player.set_track_delay(revision, TrackKind::Subtitle, 0.0)?;
            player.set_track_delay(revision, TrackKind::Secondary, 0.0)?;
            player.select_track(revision, TrackKind::Secondary, 0)?;
            assert!(selected(second, "fr") && !secondary(added));
            assert_eq!(player.status().subtitle_rows, 0);
            assert_eq!(player.tracks().subtitle_rows, 0);
            let last = player.load_subtitle(revision, &text.to_string(), "Text", "de")?;
            assert_eq!(added, last);
            assert!(selected(last, "de"));
            let document = |choice: serde_json::Value| {
                serde_json::json!({
                    "url": format!("{url}/film.smi?grant=languages"), "sami": choice
                })
                .to_string()
            };
            let preferred = document(serde_json::json!({ "language": "fr-CA" }));
            let french = player.load_subtitle(revision, &preferred, "File", "fr")?;
            let english = player.load_subtitle_for(
                revision,
                &document(serde_json::json!({ "channel": 0 })),
                "File",
                "fr",
                true,
            )?;
            assert!(selected(french, "fr") && secondary(english));
            let list = player.tracks();
            let channels: Vec<_> = list
                .tracks
                .iter()
                .filter(|track| track.sami.is_some())
                .collect();
            assert_eq!(channels.len(), 2);
            assert_eq!(channels[0].title.as_deref(), Some("Main"));
            assert_eq!(channels[0].language.as_deref(), Some("en"));
            assert_eq!(channels[1].title.as_deref(), Some("Reply"));
            for (i, track) in channels.iter().enumerate() {
                let channel = track.sami.unwrap();
                assert_eq!(channel.group, english);
                assert_eq!(channel.channel, i as u32);
                assert!(!serde_json::to_string(track)?.contains("grant="));
            }
            for channel in [2, 64] {
                let invalid = document(serde_json::json!({ "channel": channel }));
                assert!(player.load_subtitle(revision, &invalid, "", "").is_err());
                assert!(selected(french, "fr") && secondary(english));
            }
            player.swap_subtitles(revision)?;
            assert!(selected(english, "en") && secondary(french));
            player.select_track(revision, TrackKind::Secondary, 0)?;
            player.select_track(revision, TrackKind::Subtitle, 0)?;
            let attached: Vec<u32> = serde_json::from_str(
                &player.load_library_audio(revision, &format!("{url}/film.mka?grant=audio"))?,
            )?;
            assert_eq!(attached.len(), 2);
            let list = player.tracks();
            for (id, title, languages) in [
                (attached[0], "Main", &["eng", "en"][..]),
                (attached[1], "Commentary", &["fra", "fre", "fr"][..]),
            ] {
                let entry = list
                    .tracks
                    .iter()
                    .find(|t| t.kind == TrackKind::Audio && t.id == id)
                    .unwrap();
                assert_eq!(entry.title.as_deref(), Some(title));
                assert!(
                    languages.contains(&entry.language.as_deref().unwrap()),
                    "{entry:?}"
                );
            }
            assert_eq!(player.status().track_revision, revision);
            assert!(player.status().paused);
            continue;
        }
        assert_eq!(request(player, revision, 1, 72.25, "probe"), "empty");
        if name == "ambiguous" {
            assert_eq!(request(player, revision, 2, 72.25, "cache"), "empty");
            assert_eq!(request(player, revision, 2, 72.25, "probe"), "empty");
            let cached = request(player, revision, 4, 0.0, "cache");
            assert!(cached.starts_with("data:image/png;base64,"));
            assert_eq!(player.status().position, before);
            assert!(player.status().paused);
            assert_eq!(player.take_error(), None);
            continue;
        }
        assert_eq!(
            request(player, revision, 2, 72.25, "cache"),
            "probe",
            "{name}"
        );
        let start = Instant::now();
        if name == "cancel" {
            let read = root.join("cancel.mkv.read");
            wait(
                || {
                    let value = player
                        .timeline_preview(revision, r#"{"id":2,"seconds":72.25,"action":"probe"}"#)
                        .unwrap();
                    assert_eq!(value, "pending");
                    read.exists()
                },
                "The timeline probe did not start",
            );
            assert_eq!(request(player, revision, 2, 72.25, "cancel"), "empty");
            wait(
                || root.join("cancel.mkv.closed").exists(),
                "The abandoned response stayed open",
            );
            assert_eq!(request(player, revision, 2, 72.25, "probe"), "empty");
            assert_eq!(request(player, revision, 3, 70.0, "cache"), "probe");
        } else {
            let value = request(player, revision, 2, 72.25, "probe");
            if matches!(name, "movie" | "plain" | "proxied") {
                assert!(
                    value.starts_with("data:image/png;base64,"),
                    "Distant remote picture: {value}"
                );
                let image = match name {
                    "movie" => "remote.txt",
                    "proxied" => "proxied.txt",
                    _ => "plain.txt",
                };
                std::fs::write(root.join(image), value)?;
            } else {
                assert_eq!(value, "empty", "{name}");
                assert_eq!(request(player, revision, 3, 70.0, "cache"), "empty");
                assert_eq!(request(player, revision, 3, 70.0, "probe"), "empty");
                if name == "slow" {
                    assert!(start.elapsed() < Duration::from_secs(3));
                    wait(
                        || root.join("slow.mkv.closed").exists(),
                        "The deadline did not close the probe",
                    );
                }
            }
        }
        let cached = request(player, revision, 4, 0.0, "cache");
        assert!(
            cached.starts_with("data:image/png;base64,"),
            "Cached after {name}: {cached}"
        );
        let after = player.status();
        assert_eq!(after.position, before);
        assert!(after.paused);
        assert_eq!(after.track_revision, revision);
        assert_eq!(player.take_error(), None);
    }
    player.stop()?;
    wait(|| player.status().idle, "The preview movie did not close");
    mediamanager_outbound::activate(saved_route);
    if let Some(log) = std::env::var_os("MEDIAMANAGER_MPV_LOG") {
        let contents = std::fs::read(log)?;
        let text = String::from_utf8_lossy(&contents);
        let relay = url::Url::parse(mediamanager_outbound::bridge()?)?;
        assert!(
            !text.contains(relay.password().unwrap()),
            "The native player logged the proxy token"
        );
        assert!(
            !text
                .to_ascii_lowercase()
                .contains("proxy-authorization: basic "),
            "The native player logged a proxy credential"
        );
    }
    Ok(())
}
