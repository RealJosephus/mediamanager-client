#![cfg(target_os = "linux")]

mod common;
#[path = "common/subtitle_pair.rs"]
mod subtitle_pair;

use mediamanager_native_playback::{NativePlayer, PlaybackOptions, PlaybackTracks, TrackKind};
use raw_window_handle::{RawWindowHandle, WindowHandle, XcbWindowHandle};
use std::error::Error;
use std::io::{BufRead, BufReader, Write};
use std::net::TcpListener;
use std::num::NonZeroU32;
use std::thread::sleep;
use std::time::{Duration, Instant};
use x11rb::COPY_DEPTH_FROM_PARENT;
use x11rb::connection::Connection;
use x11rb::protocol::xproto::*;
use x11rb::rust_connection::RustConnection;

struct Surface {
    connection: RustConnection,
    id: Window,
}

impl Surface {
    fn handle(&self) -> WindowHandle<'_> {
        let raw = RawWindowHandle::Xcb(XcbWindowHandle::new(NonZeroU32::new(self.id).unwrap()));
        // The connection and its mapped window remain owned by this borrowed Surface.
        unsafe { WindowHandle::borrow_raw(raw) }
    }

    fn pixel(&self, x: i16, y: i16) -> Vec<u8> {
        self.connection
            .get_image(ImageFormat::Z_PIXMAP, self.id, x, y, 1, 1, u32::MAX)
            .unwrap()
            .reply()
            .unwrap()
            .data
    }

    fn matches(&self, x: i16, y: i16, bgr: [u8; 3]) -> bool {
        self.pixel(x, y)
            .iter()
            .zip(bgr)
            .all(|(a, b)| a.abs_diff(b) < 30)
    }
}

fn until(description: &str, mut condition: impl FnMut() -> bool) {
    let start = Instant::now();
    while !condition() {
        assert!(start.elapsed() < Duration::from_secs(12), "{description}");
        sleep(Duration::from_millis(25));
    }
}

fn check_tone(frequency: usize) -> Result<(), Box<dyn Error>> {
    let output = std::process::Command::new("timeout")
        .args([
            "10", "sh", "-c",
            "parec --device=tracks.monitor --rate=48000 --channels=1 --format=s16le --latency-msec=50 --raw | head -c 96000",
        ])
        .output()?;
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    assert_eq!(
        output.stdout.len(),
        96000,
        "expected one full second from the output monitor"
    );
    let pcm: Vec<_> = output
        .stdout
        .chunks_exact(2)
        .map(|pair| i16::from_le_bytes([pair[0], pair[1]]))
        .collect();
    let audible = pcm
        .chunks_exact(4800)
        .filter(|window| {
            let cycles = window
                .windows(2)
                .filter(|pair| pair[0] <= 0 && pair[1] > 0)
                .count();
            cycles.abs_diff(frequency / 10) <= 1 && window.iter().any(|&v| v > 500)
        })
        .count();
    assert!(
        audible >= 3,
        "missing {frequency} Hz at the audio output ({} samples, {audible} matching windows)",
        pcm.len()
    );
    Ok(())
}

fn check_renditions(surface: &Surface) -> Result<(), Box<dyn Error>> {
    let root = std::env::var("NATIVE_MANIFEST_FIXTURES")?;
    let url = std::env::var("NATIVE_MANIFEST_URL")?;
    let mut player = NativePlayer::attach(surface.handle(), true)?;
    let mut previous = 0;
    for (base, file) in [
        (&root, "master.m3u8"),
        (&root, "master.mpd"),
        (&url, "channel"),
        (&url, "manifest"),
    ] {
        println!("Opening multivariant stream from {file}");
        player.open_at_with_options(
            &format!("{base}/{file}"),
            6.0,
            true,
            None,
            None,
            PlaybackOptions {
                source_plugin_id: (file == "channel").then(|| "source-emby".to_owned()),
                local_recovery: match file {
                    "master.m3u8" => Some("software".into()),
                    "master.mpd" => Some("stereo".into()),
                    "channel" => Some("hls".into()),
                    _ => None,
                },
                ..Default::default()
            },
        )?;
        until("the multivariant stream did not open", || {
            assert!(player.take_error().is_none());
            player.status().track_revision != 0
                && player
                    .status()
                    .position
                    .is_some_and(|t| (t - 6.0).abs() < 0.3)
        });
        let tracks = player.tracks();
        println!("{file}: {tracks:?}");
        let manifest = tracks.manifest.expect("multiple representations");
        assert_eq!(manifest.variants.len(), 2);
        assert!(
            player
                .select_rendition(previous, manifest.variants[0].id)
                .is_err()
        );
        assert!(player.select_rendition(tracks.revision, u32::MAX).is_err());
        // Switch back after the first pair has filled the shared DASH audio cache.
        let pair = [(180, [255, 255, 0]), (360, [0, 255, 255])];
        let mut position = 6.0;
        for (index, (height, bgr)) in pair.into_iter().chain(pair).enumerate() {
            if index == 2 {
                position = 9.25;
                player.seek(position)?;
                until("the paused manifest seek did not settle", || {
                    let state = player.status();
                    state.paused
                        && !state.buffering
                        && state.position.is_some_and(|t| (t - position).abs() < 0.35)
                });
            }
            let target = manifest
                .variants
                .iter()
                .find(|item| item.height == Some(height))
                .unwrap();
            println!("{file}: selecting {height}p at {position}s");
            player.select_rendition(tracks.revision, target.id)?;
            let mut last = None;
            until(
                "the locked representation did not replace the paused frame",
                || {
                    let state = player.status();
                    assert!(player.take_error().is_none());
                    assert_eq!(state.track_revision, tracks.revision);
                    assert!(state.paused);
                    let frame = (state.height, state.position, state.buffering);
                    if last != Some(frame) {
                        println!("Decoded {frame:?}, pixel {:?}", surface.pixel(160, 90));
                        last = Some(frame);
                    }
                    !state.buffering
                        && state.height.map(u64::from) == Some(height)
                        && state.position.is_some_and(|t| (t - position).abs() < 0.35)
                        && surface.matches(160, 90, bgr)
                },
            );
            let refreshed = player.tracks();
            let current = refreshed.manifest.unwrap();
            assert_eq!(current.variants[current.selected_index].id, target.id);
            assert_eq!(
                refreshed
                    .tracks
                    .iter()
                    .filter(|track| track.kind == TrackKind::Audio && track.selected)
                    .count(),
                1
            );
        }
        previous = tracks.revision;
        player.stop()?;
        until("the manifest did not stop", || player.status().idle);
    }
    let open_split = |origin: &str| {
        player.open_at_with_options(
            &format!("{url}/split-audio.mp4"),
            6.0,
            true,
            None,
            None,
            PlaybackOptions {
                media_referrer: Some(origin.to_owned()),
                ..Default::default()
            },
        )
    };
    for rejected in [
        "http://media.example",
        "https://media.example/file",
        "https://user@media.example",
        "https://media.example/,pause=no",
    ] {
        assert!(open_split(rejected).is_err());
    }
    open_split("https://media.example")?;
    until("the standalone audio did not open", || {
        player.status().track_revision != 0
            && player
                .status()
                .position
                .is_some_and(|p| (p - 6.0).abs() < 0.3)
    });
    let revision = player.status().track_revision;
    let audio_id = |list: PlaybackTracks| {
        list.tracks
            .into_iter()
            .find(|t| t.kind == TrackKind::Audio && t.selected)
            .map(|t| t.id)
    };
    let initial_audio = audio_id(player.tracks()).expect("selected standalone audio track");
    assert!(
        player
            .select_library_video(previous, &format!("{url}/split-low.mp4"))
            .is_err()
    );
    assert!(
        player
            .select_library_video(revision, "file:///local")
            .is_err()
    );
    for (quality, color) in [("low", [255, 255, 0]), ("high", [0, 255, 255])] {
        player.select_library_video(revision, &format!("{url}/split-{quality}.mp4"))?;
        until(
            "the separate video did not follow the paused audio clock",
            || {
                let state = player.status();
                assert!(player.take_error().is_none());
                assert_eq!(state.track_revision, revision);
                assert!(state.paused);
                state.position.is_some_and(|p| (p - 6.0).abs() < 0.35)
                    && surface.matches(160, 90, color)
            },
        );
        assert_eq!(audio_id(player.tracks()), Some(initial_audio));
    }
    player.set_paused(false)?;
    until("the audio timeline did not advance", || {
        player.status().position.is_some_and(|p| p > 6.5)
    });
    let time = player.status().position.unwrap();
    player.select_library_video(revision, &format!("{url}/split-low.mp4"))?;
    until("the running video did not change rendition", || {
        let state = player.status();
        assert_eq!(state.track_revision, revision);
        assert!(state.position.is_some_and(|p| p >= time - 0.1));
        !state.paused && surface.matches(160, 90, [255, 255, 0])
    });
    assert_eq!(audio_id(player.tracks()), Some(initial_audio));
    check_tone(880)?;
    player.stop()?;
    until("the split resources did not close", || player.status().idle);

    // Both DASH tracks must see the same page context. The next unrelated
    // playlist entry must not inherit any site-specific request fields.
    player.open_at_with_options(
        &format!("{url}/site-audio.mp4"),
        6.0,
        true,
        None,
        None,
        PlaybackOptions {
            site_request: Some(mediamanager_native_playback::SiteRequest {
                page: "https://media.example/watch/?private=1#fragment".parse()?,
                user_agent: "Engine/1.0 (Platform, Browser)".into(),
                language: Some("en-US,fr;q=0.9".into()),
                video: Some(format!("{url}/site-high.mp4").parse()?),
            }),
            ..Default::default()
        },
    )?;
    until("the page audio did not open", || {
        assert!(player.take_error().is_none());
        player.status().track_revision != 0
    });
    until("the page video did not render", || {
        surface.matches(160, 90, [0, 255, 255])
    });
    player.stop()?;
    until("the page resources did not close", || player.status().idle);

    let music_source = "source-jellyfin";
    player.open_at_with_options(
        &format!("{url}/redirect.flac"),
        0.0,
        true,
        None,
        None,
        PlaybackOptions {
            source_plugin_id: Some(music_source.to_owned()),
            ..Default::default()
        },
    )?;
    until("the first queued track did not open", || {
        player.status().track_revision != 0
    });
    let first = player.status().track_revision;
    assert!(
        player
            .queue_music(revision, &format!("{url}/second.flac"), 0.0, music_source)
            .is_err()
    );
    assert!(player.queue_music(first, "file:///local", 0.0, "").is_err());
    assert!(player.queue_music(first, "", f64::NAN, "").is_err());
    assert!(player.queue_music(first, "", 25.0, "").is_err());
    player.queue_music(first, "", -6.0, "")?;
    player.queue_music(first, &format!("{url}/first.flac"), 0.0, music_source)?;
    player.queue_music(first, "", 0.0, "")?;
    player.queue_music(first, &format!("{url}/second.flac"), 24.0, music_source)?;
    assert_eq!(player.status().track_revision, first);
    let monitor = std::process::Command::new("timeout")
        .args(["10", "sh", "-c",
        "parec --device=tracks.monitor --rate=48000 --channels=1 --format=s16le --latency-msec=50 --raw | head -c 432000"])
        .stdout(std::process::Stdio::piped()).spawn()?;
    sleep(Duration::from_millis(200));
    player.set_paused(false)?;
    let output = monitor.wait_with_output()?;
    assert!(output.status.success());
    let pcm: Vec<_> = output
        .stdout
        .chunks_exact(2)
        .map(|pair| i16::from_le_bytes([pair[0], pair[1]]))
        .collect();
    let tones: Vec<_> = pcm
        .chunks_exact(4800)
        .map(|samples| {
            samples
                .windows(2)
                .filter(|pair| pair[0] <= 0 && pair[1] > 0)
                .count()
        })
        .collect();
    let left = tones
        .iter()
        .rposition(|n| n.abs_diff(44) <= 1)
        .expect("missing first track");
    let right = tones
        .iter()
        .enumerate()
        .skip(left + 1)
        .find(|(_, n)| n.abs_diff(88) <= 1)
        .expect("missing second track")
        .0;
    let peak = |n: usize| {
        pcm[n * 4800..(n + 1) * 4800]
            .iter()
            .map(|s| s.unsigned_abs())
            .max()
            .unwrap()
    };
    let (quiet, limited) = (peak(left - 2), peak(right + 2));
    println!("Music peaks after attenuation and limiting: {quiet}, {limited}");
    assert!((1400..2700).contains(&quiet), "file-local attenuation");
    assert!(
        (28000..=32500).contains(&limited),
        "peak-safe gain on the next entry"
    );
    let mut silence = 0;
    let mut longest = 0;
    for sample in &pcm[left * 4800..(right + 1) * 4800] {
        silence = if sample.unsigned_abs() < 32 {
            silence + 1
        } else {
            0
        };
        longest = longest.max(silence);
    }
    println!(
        "44.1 kHz to 48 kHz, longest quiet interval at transition: {longest} samples, crossings {tones:?}"
    );
    assert!(longest < 1200, "25 ms or longer dropout between tracks");
    let next = player.status();
    assert_eq!(next.music_from, Some(first));
    assert_ne!(next.track_revision, first);
    assert!(!next.paused && next.position.is_some_and(|p| p > 0.25));
    assert!(player.queue_music(first, "", 0.0, "").is_err());
    player.set_paused(true)?;
    until("the next song did not pause", || player.status().paused);
    assert!(!player.seek_on_track(first, 0.0)?);
    assert!(!player.seek_on_track(0, 0.0)?);
    assert!(player.status().position.is_some_and(|p| p > 0.25));
    assert!(player.seek_on_track(next.track_revision, -1.0).is_err());
    assert!(player.seek_on_track(next.track_revision, f64::NAN).is_err());
    assert!(player.seek_on_track(next.track_revision, 0.125)?);
    until("the active song did not seek", || {
        let state = player.status();
        state.paused && state.position.is_some_and(|p| (p - 0.125).abs() < 0.01)
    });
    for (cue, rate) in [(2.25, 1.5), (1.0, 0.75), (0.125, 1.0)] {
        assert!(player.seek_on_track(next.track_revision, cue)?);
        until("the paused song did not reach the lyric", || {
            let state = player.status();
            state.paused
                && !state.buffering
                && state.position.is_some_and(|p| (p - cue).abs() < 0.01)
        });
        player.set_playback_level(next.track_revision, "rate", rate)?;
        until("the paused speed change did not settle", || {
            let state = player.status();
            !state.buffering && state.levels.rate == Some(rate)
        });
        // Observe multiple output periods, past mpv's provisional seek time.
        for _ in 0..8 {
            sleep(Duration::from_millis(50));
            let state = player.status();
            assert_eq!(state.track_revision, next.track_revision);
            assert!(
                state.paused && state.position.is_some_and(|p| (p - cue).abs() < 0.01),
                "lyric at {cue} moved to {:?} at speed {rate}",
                state.position
            );
        }
    }
    player.queue_music(next.track_revision, "", 0.0, "")?;
    // Reopen between samples as on a TV surface transition. Rounding down
    // must not move the lyric to its predecessor or accumulate on reopen.
    for rate in [1.5, 0.75] {
        let target = 2.000007;
        let options = PlaybackOptions {
            levels: mediamanager_native_playback::PlaybackLevels {
                rate: Some(rate),
                ..Default::default()
            },
            source_plugin_id: Some(music_source.to_owned()),
            ..Default::default()
        };
        player.open_at_with_options(
            &format!("{url}/second.flac"),
            target,
            true,
            None,
            None,
            options,
        )?;
        until("the paused song did not reopen at its lyric", || {
            let state = player.status();
            state.track_revision != 0
                && state.paused
                && !state.buffering
                && state.levels.rate == Some(rate)
                && state.position == Some(target)
        });
        for _ in 0..6 {
            sleep(Duration::from_millis(50));
            assert_eq!(player.status().position, Some(target));
        }
        player.set_paused(false)?;
        until("the reopened song kept a stale paused position", || {
            player.status().position.is_some_and(|p| p > target + 0.1)
        });
    }
    player.stop()?;
    until("music output did not close", || player.status().idle);
    Ok(())
}

fn check_tracks(surface: &Surface) -> Result<(), Box<dyn Error>> {
    let movie = std::env::var("NATIVE_TRACK_FIXTURE")?;
    let mut player = NativePlayer::attach(surface.handle(), true)?;
    player.open_at(&movie, 2.0, true)?;
    until("the multitrack movie did not load", || {
        assert!(player.take_error().is_none());
        player.status().track_revision != 0
            && player
                .status()
                .position
                .is_some_and(|t| (2.0 - t).abs() < 0.1)
    });
    let list = player.tracks();
    assert_eq!(list.tracks.len(), 4);
    let chapters: Vec<_> = list
        .chapters
        .iter()
        .map(|chapter| (chapter.start, chapter.title.as_str()))
        .collect();
    assert_eq!(chapters, [(0.0, "Opening"), (10.0, "Finale")]);
    for (kind, id, title, languages) in [
        (TrackKind::Audio, 1, "Main", &["eng", "en"][..]),
        (TrackKind::Audio, 2, "Commentary", &["fra", "fre", "fr"][..]),
        (TrackKind::Subtitle, 1, "Left", &["eng", "en"][..]),
        (TrackKind::Subtitle, 2, "Right", &["fra", "fre", "fr"][..]),
    ] {
        let track = list
            .tracks
            .iter()
            .find(|t| t.kind == kind && t.id == id)
            .unwrap();
        assert_eq!(track.title.as_deref(), Some(title));
        assert!(
            languages.contains(&track.language.as_deref().unwrap()),
            "{track:?}"
        );
    }
    let revision = list.revision;
    assert_eq!(player.status().levels.rate, Some(1.0));
    assert_eq!(player.status().levels.volume, Some(100.0));
    assert_eq!(player.status().levels.muted, Some(false));
    player.set_playback_level(revision, "rate", 4.0)?;
    assert_eq!(player.status().levels.rate, Some(4.0));
    player.set_playback_level(revision, "rate", 1.5)?;
    player.set_playback_level(revision, "volume", 65.0)?;
    player.set_playback_level(revision, "muted", 1.0)?;
    let levels = player.status().levels;
    assert_eq!(levels.rate, Some(1.5));
    assert_eq!(levels.volume, Some(65.0));
    assert_eq!(levels.muted, Some(true));
    for (key, value) in [
        ("rate", 4.25),
        ("muted", 2.0),
        ("volume", 101.0),
        ("ao-volume", 0.0),
    ] {
        assert!(player.set_playback_level(revision, key, value).is_err());
    }
    assert_eq!(player.status().levels, levels);
    player.set_playback_level(revision, "volume", 100.0)?;
    player.set_playback_level(revision, "muted", 0.0)?;
    for (id, hz) in [(1, 440), (2, 880)] {
        player.select_track(revision, TrackKind::Audio, id)?;
        until(
            "audio selection did not preserve the paused timeline",
            || {
                let state = player.status();
                state.paused
                    && state.position.is_some_and(|t| (2.0 - t).abs() < 0.1)
                    && player
                        .tracks()
                        .tracks
                        .iter()
                        .any(|t| t.kind == TrackKind::Audio && t.id == id && t.selected)
            },
        );
        player.set_paused(false)?;
        check_tone(hz)?;
        player.set_paused(true)?;
        assert_eq!(player.status().levels.rate, Some(1.5));
        player.seek(2.0)?;
        until("the paused seek did not settle", || {
            player
                .status()
                .position
                .is_some_and(|t| (2.0 - t).abs() < 0.1)
        });
    }
    for id in [1, 2, 0] {
        player.select_track(revision, TrackKind::Subtitle, id)?;
        until(
            "the selected subtitle did not reach the paused video",
            || {
                let state = player.status();
                state.paused
                    && state.position.is_some_and(|t| (2.0 - t).abs() < 0.1)
                    && surface.matches(40, 32, if id == 1 { [0, 0, 255] } else { [0, 255, 0] })
                    && surface.matches(240, 32, if id == 2 { [255, 0, 0] } else { [0, 255, 0] })
            },
        );
    }
    assert!(player.select_track(revision, TrackKind::Audio, 0).is_err());
    assert!(
        player
            .select_track(revision, TrackKind::Subtitle, 3)
            .is_err()
    );
    player.open_at_with_tracks(&movie, 2.0, true, Some(2), Some(0))?;
    assert!(player.select_track(revision, TrackKind::Audio, 1).is_err());
    until("reopening the same file did not publish new tracks", || {
        assert!(player.take_error().is_none());
        let next = player.status().track_revision;
        next != 0 && next != revision
    });
    assert!(
        player
            .select_track(revision, TrackKind::Subtitle, 0)
            .is_err()
    );
    assert!(player.set_playback_level(revision, "rate", 0.5).is_err());
    assert_eq!(player.status().levels.rate, Some(1.0));
    let restored = player.tracks();
    let selected: Vec<_> = restored
        .tracks
        .iter()
        .filter(|t| t.selected)
        .map(|t| (t.kind, t.id))
        .collect();
    assert_eq!(selected, [(TrackKind::Audio, 2)]);
    player.select_track(restored.revision, TrackKind::Subtitle, 2)?;
    let check_cues =
        |player: &mut NativePlayer<WindowHandle<'_>>, position, enabled, step: &str| {
            let start = Instant::now();
            while !common::paused_track_frame(player, position, enabled, |x, y, [r, g, b]| {
                surface.matches(x, y, [b, g, r])
            }) {
                assert!(
                    start.elapsed() < Duration::from_secs(12),
                    "{step} at {position} seconds, player {:?}, BGR samples {:?}",
                    player.status(),
                    [(40, 32), (240, 32), (240, 80), (160, 128)].map(|(x, y)| surface.pixel(x, y))
                );
                sleep(Duration::from_millis(25));
            }
        };
    check_cues(&mut player, 2.0, true, "selecting indexed subtitles");
    player.seek(18.0)?;
    check_cues(
        &mut player,
        18.0,
        true,
        "seeking forward with indexed subtitles",
    );
    player.seek(2.0)?;
    check_cues(
        &mut player,
        2.0,
        true,
        "seeking back with indexed subtitles",
    );
    for at in [2.0, 18.0, 2.0, 18.0, 2.0] {
        player.seek(at)?;
        for _ in 0..3 {
            player.select_track(restored.revision, TrackKind::Subtitle, 0)?;
            check_cues(&mut player, at, false, "clearing paused subtitles");
            player.select_track(restored.revision, TrackKind::Subtitle, 2)?;
            check_cues(&mut player, at, true, "restoring paused subtitles");
        }
    }
    drop(player);
    let mut player = NativePlayer::attach(surface.handle(), true)?;
    player.open_at_with_tracks(&movie, 18.0, true, Some(2), Some(2))?;
    check_cues(&mut player, 18.0, true, "opening with indexed subtitles");
    let unindexed = std::env::var("NATIVE_UNINDEXED_TRACK_FIXTURE")?;
    for (file, index) in [
        (&movie, "with on-disk cues"),
        (&unindexed, "without on-disk cues"),
    ] {
        player.open_at_with_tracks(file, 18.0, true, Some(2), Some(0))?;
        check_cues(
            &mut player,
            18.0,
            false,
            &format!("disabling subtitles {index}"),
        );
        let tracks = player.tracks();
        assert!(
            tracks
                .tracks
                .iter()
                .all(|track| track.kind != TrackKind::Subtitle || !track.selected)
        );
        player.select_track(tracks.revision, TrackKind::Subtitle, 2)?;
        check_cues(
            &mut player,
            18.0,
            true,
            &format!("enabling subtitles {index}"),
        );
    }
    player.open(&movie)?;
    until(
        "a freshly opened file did not select its own default audio",
        || {
            assert!(player.take_error().is_none());
            player
                .tracks()
                .tracks
                .iter()
                .any(|t| t.kind == TrackKind::Audio && t.id == 1 && t.selected)
        },
    );
    player.stop()?;
    assert!(player.tracks().tracks.is_empty());
    player.open_at_with_tracks(&unindexed, 18.0, true, Some(2), Some(2))?;
    check_cues(&mut player, 18.0, true, "opening without on-disk cues");
    let selected: Vec<_> = player
        .tracks()
        .tracks
        .into_iter()
        .filter(|track| track.selected)
        .map(|track| (track.kind, track.id))
        .collect();
    assert_eq!(selected, [(TrackKind::Audio, 2), (TrackKind::Subtitle, 2)]);
    player.seek(2.0)?;
    check_cues(&mut player, 2.0, true, "seeking back without on-disk cues");
    Ok(())
}

fn check_srgb_mapping(surface: &Surface, fixtures: &std::path::Path) -> Result<(), Box<dyn Error>> {
    let player = NativePlayer::attach(surface.handle(), true)?;
    player.tone_map_to_srgb()?;
    // The square movie is centered in the 320 by 180 window. X11 stores BGRX.
    let read = |offset: i16| {
        [92, 137, 182, 227].map(|x| {
            let bgr = surface.pixel(x + offset, 90);
            [bgr[2], bgr[1], bgr[0]]
        })
    };
    for curve in ["pq", "hlg"] {
        let movie = fixtures.join(format!("headset-{curve}.mp4"));
        player.open_at(movie.to_str().unwrap(), 0.5, true)?;
        until("the four HDR gray patches did not appear", || {
            let [black, dim, bright, white] = read(0).map(|rgb| rgb[1]);
            black < 23 && dim > 28 && dim < 145 && bright > 140 && white > 235
        });
        for (time, reverse) in [(4.5, false), (6.5, true), (4.5, false)] {
            player.seek(time)?;
            let mut last = None;
            until(
                "the mapped RGB colors differ from the Rec. 709 patches",
                || {
                    let samples = [-2, 0, 2].map(|offset| {
                        let mut rgb = read(offset);
                        if reverse {
                            rgb.reverse();
                        }
                        rgb
                    });
                    let patch = surface.pixel(160, 22);
                    let lit = patch[1];
                    let expected = [[lit, 0, 0], [0, lit, 0], [0, 0, lit], [lit, lit, 0]];
                    if last != Some(samples) {
                        println!("{curve} at {time}s: {samples:?}, reference {expected:?}");
                        last = Some(samples);
                    }
                    (29..145).contains(&lit)
                        && patch[0].abs_diff(lit) <= 6
                        && patch[2].abs_diff(lit) <= 6
                        && samples.iter().all(|rgb| {
                            rgb.iter()
                                .flatten()
                                .zip(expected.iter().flatten())
                                .all(|(a, b)| a.abs_diff(*b) <= 18)
                        })
                },
            );
        }
        player.stop()?;
        until("the HDR video did not stop", || player.status().idle);
    }
    Ok(())
}

#[test]
fn embeds_gpu_next_resizes_seeks_and_joins_the_video_child() -> Result<(), Box<dyn Error>> {
    let file = std::env::var("NATIVE_MEDIA_FIXTURE")?;
    let (connection, index) = x11rb::connect(None)?;
    let screen = &connection.setup().roots[index];
    let id = connection.generate_id()?;
    connection
        .create_window(
            COPY_DEPTH_FROM_PARENT,
            id,
            screen.root,
            0,
            0,
            320,
            180,
            0,
            WindowClass::INPUT_OUTPUT,
            screen.root_visual,
            &CreateWindowAux::new().background_pixel(screen.black_pixel),
        )?
        .check()?;
    connection.map_window(id)?.check()?;
    connection.flush()?;
    let surface = Surface { connection, id };
    let mut player = NativePlayer::attach(surface.handle(), true)?;
    common::timeline::check(&mut player)?;
    let green = |p: &[u8]| p.len() >= 3 && p[1] > 160 && p[0] < 60 && p[2] < 60;
    let black = |p: &[u8]| p.len() >= 3 && p[..3].iter().all(|v| *v < 20);
    for _ in 0..2 {
        player.open(&file)?;
        let mut previous_position = None;
        until("gpu-next did not present decoded pixels", || {
            let status = player.status();
            let advancing = previous_position
                .zip(status.position)
                .is_some_and(|(previous, current)| current > previous);
            previous_position = status.position;
            status.video_output.as_deref() == Some("gpu-next")
                && status.width == Some(128)
                && status.height == Some(72)
                && status.duration.is_some_and(|t| (t - 8.0).abs() < 0.1)
                && !status.paused
                && advancing
                && green(&surface.pixel(120, 90))
        });
        let stats = player.statistics();
        assert_eq!(stats.output.as_deref(), Some("gpu-next"));
        assert!(stats.context.is_some());
        assert_eq!(stats.video_codec.as_deref(), Some("ffv1"));
        assert!(stats.hevc_views.is_none());
        assert_eq!(stats.source_fps, Some(24.0));
        assert_eq!((stats.width, stats.height), (Some(128), Some(72)));
        assert!(
            stats
                .display_aspect
                .is_some_and(|aspect| (aspect - 16.0 / 9.0).abs() < 0.001)
        );
        player.set_paused(true)?;
        until("pause did not reach the current file", || {
            player.status().paused
        });
        player.seek(2.0)?;
        until("the paused seek did not settle", || {
            let status = player.status();
            status.paused && status.position.is_some_and(|t| (t - 2.0).abs() < 0.1)
        });
        surface
            .connection
            .configure_window(id, &ConfigureWindowAux::new().width(240).height(240))?
            .check()?;
        until("resized surface did not letterbox the source", || {
            green(&surface.pixel(120, 120)) && black(&surface.pixel(120, 10))
        });
        let revision = common::check_foreground_movie(
            &mut player,
            |label, check| until(label, check),
            |x, y| {
                let pixel = surface.pixel(x, y);
                pixel[0] > 170 && pixel[1] < 70 && pixel[2] > 170
            },
        )?;
        println!(
            "version={:?}, status={:?}, center={:?}, top={:?}",
            player.version(),
            player.status(),
            surface.pixel(120, 120),
            surface.pixel(120, 10)
        );
        player.set_paused(false)?;
        player.stop()?;
        until("player did not stop", || player.status().idle);
        assert!(
            player
                .update_foreground_mask(revision, r#"{"type":"clear"}"#)
                .is_err()
        );
        surface
            .connection
            .configure_window(id, &ConfigureWindowAux::new().width(320).height(180))?
            .check()?;
    }
    assert!(player.seek(f64::NAN).is_err());
    let stereo = std::path::PathBuf::from(std::env::var("NATIVE_STEREO_FIXTURES")?);
    for (name, expected) in [("right-first.mkv", "sbs2r"), ("top-first.mp4", "ab2l")] {
        player.open(stereo.join(name).to_str().unwrap())?;
        until(
            "the native player did not expose the container stereo layout",
            || {
                player.statistics().stereo_mode.as_deref() == Some(expected)
                    && green(&surface.pixel(160, 90))
            },
        );
        println!("{name} displayed with stereo layout {expected}");
        assert!(player.statistics().projection.is_none());
        player.stop()?;
        until("stereo playback did not stop", || player.status().idle);
    }
    for (name, projection) in [
        ("sphere.mp4", "equirectangular"),
        ("sphere.mkv", "equirectangular"),
        ("half.mp4", "half-equirectangular"),
        ("half.mkv", "half-equirectangular"),
        ("partial.mp4", "partial-equirectangular"),
        ("partial.mkv", "partial-equirectangular"),
        ("apple-half.mp4", "half-equirectangular"),
        ("apple-fisheye.mp4", "fisheye"),
        ("cube.mp4", "cubemap"),
        ("cube.mkv", "cubemap"),
        ("cube-unknown.mkv", "unknown"),
    ] {
        player.open(stereo.join(name).to_str().unwrap())?;
        let angles = if name.starts_with("apple-") {
            [0.0; 3]
        } else {
            [30.0, -15.0, 45.0]
        };
        until(
            "the native player did not report the projected video",
            || {
                let stats = player.statistics();
                stats.projection.as_deref() == Some(projection)
                    && stats.projection_pose == Some(angles)
                    && stats.cube_padding == (projection == "cubemap").then_some(4)
                    && green(&surface.pixel(160, 90))
            },
        );
        println!("{name} displayed with projection {projection}, pose {angles:?}");
        player.stop()?;
        until("panoramic playback did not stop", || player.status().idle);
    }
    let spatial = std::env::var("NATIVE_MULTIVIEW_FIXTURE")?;
    player.open_at(&spatial, 0.5, true)?;
    until("the base eye did not play independently", || {
        player.statistics().hevc_views.as_deref() == Some("left-right")
            && player.status().width == Some(128)
            && surface.pixel(240, 90)[2] > 200
    });
    player.stop()?;
    until("the spatial preview did not stop", || player.status().idle);
    player.enable_hevc_stereo()?;
    player.open_at(&spatial, 0.5, true)?;
    until("the two-view decoder did not start", || {
        player.status().position.is_some() && player.status().width == Some(256)
    });
    for (time, left, right) in [
        (0.5, [0, 0, 255], [255, 0, 0]),
        (2.5, [255, 0, 255], [255, 255, 0]),
        (0.75, [0, 0, 255], [255, 0, 0]),
    ] {
        player.seek(time)?;
        until(
            "both synchronized HEVC views did not reach the display",
            || {
                let matches = |x, expected: &[u8; 3]| {
                    surface
                        .pixel(x, 90)
                        .iter()
                        .zip(expected)
                        .all(|(a, b)| a.abs_diff(*b) < 32)
                };
                let status = player.status();
                status.paused
                    && status.position.is_some_and(|t| (time - t).abs() < 0.1)
                    && (status.width, status.height) == (Some(256), Some(72))
                    && player.statistics().stereo_mode.as_deref() == Some("sbs2l")
                    && matches(80, &left)
                    && matches(240, &right)
            },
        );
        println!(
            "MV-HEVC at {time}s, left/right BGR {:?} {:?}",
            surface.pixel(80, 90),
            surface.pixel(240, 90)
        );
    }
    player.stop()?;
    until("the spatial player did not stop", || player.status().idle);
    // The adapter probe has already finished. Each subsequent denial must
    // still reach this player with only the corresponding HTTP status.
    for status in [403, 503] {
        let server = TcpListener::bind("127.0.0.1:0")?;
        let address = server.local_addr()?;
        let denied = std::thread::spawn(move || {
            let (mut client, _) = server.accept().unwrap();
            let mut headers = BufReader::new(&client);
            let mut line = String::new();
            while headers.read_line(&mut line).unwrap() > 0 && !line.trim().is_empty() {
                line.clear();
            }
            write!(
                client,
                "HTTP/1.1 {status} Private reason\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
            )
            .unwrap();
        });
        player.open(&format!("http://{address}/denied.mkv?key=fixture"))?;
        until("missing HTTP denial from the decoder", || {
            if let Some(code) = player.take_error() {
                assert_eq!(code, format!("media-http-{status}"));
                return true;
            }
            false
        });
        denied.join().unwrap();
    }
    player.open(&format!("{file}.missing"))?;
    until("missing media did not report an asynchronous error", || {
        if let Some(code) = player.take_error() {
            assert_eq!(code, "media-open");
            return true;
        }
        false
    });
    let start = Instant::now();
    drop(player);
    assert!(start.elapsed() < Duration::from_secs(2));
    assert!(
        surface
            .connection
            .query_tree(id)?
            .reply()?
            .children
            .is_empty()
    );
    let hdr = std::env::var("NATIVE_HDR_FIXTURES")?;
    check_srgb_mapping(&surface, std::path::Path::new(&hdr))?;
    check_renditions(&surface)?;
    check_tracks(&surface)?;
    subtitle_pair::check_font_reload(&surface)?;
    subtitle_pair::check(&surface)?;
    Ok(())
}
