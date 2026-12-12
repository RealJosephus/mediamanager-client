use super::NativePlayer;
use serde_json::json;
use std::process::Command;
use std::time::{Duration, Instant};

#[test]
fn filters_measure_pcm_and_restore_existing_chain() -> Result<(), Box<dyn std::error::Error>> {
    let dir = tempfile::tempdir()?;
    let fixture = dir.path().join("two-band stereo.wav");
    let samples = "aevalsrc=sin(2*PI*150*t)*if(lt(t\\,4)\\,0.65\\,0.015)|sin(2*PI*2200*t)*if(lt(t\\,4)\\,0.65\\,0.015):s=48000:d=12";
    assert!(
        Command::new("ffmpeg")
            .args([
                "-loglevel",
                "error",
                "-f",
                "lavfi",
                "-i",
                samples,
                "-c:a",
                "pcm_f32le"
            ])
            .arg(&fixture)
            .status()?
            .success()
    );
    let player = NativePlayer::create((), "0".into(), "auto", true)?;
    player.command(&["set", "ao", "null"])?;
    // A configured passthrough codec does not suppress filters for an unrelated PCM track.
    player.command(&["set", "audio-spdif", "ac3,dts-hd"])?;
    player.open_at(fixture.to_str().unwrap(), 0.0, false)?;
    let wait = |check: &mut dyn FnMut() -> bool| {
        let start = Instant::now();
        while !check() {
            assert!(
                start.elapsed() < Duration::from_secs(8),
                "Timed out waiting for PCM output: {:?}",
                player.status()
            );
            std::thread::sleep(Duration::from_millis(12));
        }
    };
    wait(&mut || {
        player
            .status()
            .playback_filters
            .contains(&super::FilterKind::Compressor)
    });
    let revision = player.status().track_revision;
    player.command(&["af", "add", "@mm-playback-audio:lavfi=[volume=0.8]"])?;
    let baseline_chain = player.property(c"af");
    let level = |time| -> Result<[f64; 2], Box<dyn std::error::Error>> {
        player.command(&["af","add","@meter:lavfi=[astats=metadata=1:reset=1:measure_perchannel=RMS_level:measure_overall=none]"])?;
        player.seek(time)?;
        // The playback clock can enter the measurement window before the
        // new filter graph publishes its first per-channel metadata.
        let mut sample = None;
        wait(&mut || {
            if !player
                .status()
                .position
                .is_some_and(|p| p > time + 0.45 && p < time + 1.5)
            {
                return false;
            }
            sample = player
                .filter_number(c"af-metadata/meter/by-key/lavfi.astats.1.RMS_level")
                .zip(player.filter_number(c"af-metadata/meter/by-key/lavfi.astats.2.RMS_level"));
            sample.is_some()
        });
        let (left, right) = sample.ok_or("Missing stereo PCM measurement")?;
        let result = [left, right];
        player.command(&["af", "remove", "@meter"])?;
        Ok(result)
    };
    let update = |value: serde_json::Value| player.playback_filter(revision, &value.to_string());
    let before = level(1.0)?;
    let quiet = level(6.0)?;
    update(
        json!({"type":"set","operation":{"kind":"compressor","thresholdDb":-21,"ratio":4,"attackMs":12,"releaseMs":180}}),
    )?;
    let loud_drc = level(1.0)?;
    let quiet_drc = level(6.0)?;
    let reduction = (before[1] - quiet[1]) - (loud_drc[1] - quiet_drc[1]);
    assert!(
        reduction > 5.0 && (quiet[1] - quiet_drc[1]).abs() < 0.2,
        "DRC {reduction} dB"
    );
    update(
        json!({"type":"set","operation":{"kind":"equalizer","frequencyHz":2200,"q":0.85,"gainDb":4}}),
    )?;
    let both = level(1.0)?;
    update(json!({"type":"clear","kind":"compressor"}))?;
    let speech = level(1.0)?;
    assert!((speech[1] - before[1] - 4.0).abs() < 0.15 && (speech[0] - before[0]).abs() < 0.2);
    assert!(both[1] < speech[1] - 5.0);
    update(json!({"type":"clear","kind":"equalizer"}))?;
    assert_eq!(player.property(c"af"), baseline_chain);
    let restored = level(1.0)?;
    assert!((restored[1] - before[1]).abs() < 0.15);
    println!(
        "PCM RMS dBFS: original {before:?}, quiet {quiet:?}, DRC {loud_drc:?}, quiet DRC {quiet_drc:?}, both {both:?}, EQ {speech:?}, off {restored:?}; dynamic range reduction {reduction:.2} dB"
    );
    // A replacement may arrive with an active plugin. File-local audio state must leave the baseline intact.
    update(
        json!({"type":"set","operation":{"kind":"equalizer","frequencyHz":2200,"q":0.85,"gainDb":4}}),
    )?;
    player.open_at(fixture.to_str().unwrap(), 0.0, false)?;
    wait(&mut || {
        let s = player.status();
        s.track_revision != 0 && s.track_revision != revision
    });
    assert_eq!(player.property(c"af"), baseline_chain);
    assert!(update(json!({"type":"clear","kind":"equalizer"})).is_err());
    Ok(())
}
