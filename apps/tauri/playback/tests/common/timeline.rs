use mediamanager_native_playback::{NativePlayer, PlaybackOptions, SiteRequest, TrackKind};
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
    ] {
        let file = format!("{name}.mkv");
        player.open_at_with_options(
            &format!("{url}/{file}"),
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
            assert_eq!(
                second,
                player.load_subtitle(revision, &pair(1, &data), "", "")?
            );
            assert!(selected(second, "fr"));
            let text = serde_json::json!({ "url": format!("{url}/last.srt?grant=text") });
            let last = player.load_subtitle(revision, &text.to_string(), "Text", "de")?;
            assert!(selected(last, "de"));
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
            if matches!(name, "movie" | "plain") {
                assert!(
                    value.starts_with("data:image/png;base64,"),
                    "Distant remote picture: {value}"
                );
                let image = if name == "movie" {
                    "remote.txt"
                } else {
                    "plain.txt"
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
    Ok(())
}
