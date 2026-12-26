use super::{FilterKind, NativePlayer};
use serde_json::{Value, json};
use std::collections::BTreeSet;
use std::process::Command;
use std::time::{Duration, Instant};

#[test]
fn filters_measure_high_depth_ramp_and_restore_nondefault_options()
-> Result<(), Box<dyn std::error::Error>> {
    let dir = tempfile::tempdir()?;
    let movie = dir.path().join("10-bit ramp.mkv");
    let source = "nullsrc=s=640x128:r=12:d=12,format=yuv420p10le,geq=lum='if(between(Y,12,115),64+X,64)':cb=512:cr=512";
    assert!(
        Command::new("ffmpeg")
            .args([
                "-loglevel",
                "error",
                "-f",
                "lavfi",
                "-i",
                source,
                "-c:v",
                "ffv1",
                "-threads",
                "1"
            ])
            .arg(&movie)
            .status()?
            .success()
    );

    let player = NativePlayer::create((), "-1".into(), "auto", true)?;
    for (name, value) in [
        ("video-sync", "display-vdrop"),
        ("tscale", "linear"),
        ("interpolation", "no"),
        ("video-crop", "602x112+18+8"),
        ("screenshot-high-bit-depth", "yes"),
    ] {
        player.command(&["set", name, value])?;
    }
    player.open_at(movie.to_str().unwrap(), 0.0, false)?;
    let start = Instant::now();
    while !player
        .status()
        .playback_filters
        .contains(&FilterKind::Resample)
    {
        assert!(
            start.elapsed() < Duration::from_secs(8),
            "Missing display clock for the ramp"
        );
        std::thread::sleep(Duration::from_millis(20));
    }
    player.set_paused(true)?;
    let revision = player.status().track_revision;
    let request = |command: Value| -> Result<Value, Box<dyn std::error::Error>> {
        Ok(serde_json::from_str(
            &player.playback_filter(revision, &command.to_string())?,
        )?)
    };
    let options = || {
        [c"video-sync", c"tscale", c"interpolation", c"video-crop"]
            .map(|p| player.property(p).unwrap())
    };
    let original = options();
    let snapshot = |label: &str,
                    width: usize,
                    height: usize|
     -> Result<(Vec<u8>, usize), Box<dyn std::error::Error>> {
        let path = dir.path().join(format!("{label}.png"));
        // A paused VO redraw is asynchronous. Wait for the new geometry on the actual
        // readback before measuring the ramp, without resuming or seeking the movie.
        let start = Instant::now();
        loop {
            player.command(&["screenshot-to-file", path.to_str().unwrap(), "video"])?;
            let png = std::fs::read(&path)?;
            assert_eq!(png[24], 16, "Expected high-bit-depth PNG readback");
            let w = u32::from_be_bytes(png[16..20].try_into()?) as usize;
            let h = u32::from_be_bytes(png[20..24].try_into()?) as usize;
            if (w, h) == (width, height) {
                break;
            }
            assert!(
                start.elapsed() < Duration::from_secs(5),
                "Expected {width}x{height}, received {w}x{h}"
            );
            std::thread::sleep(Duration::from_millis(40));
        }
        let frame = Command::new("ffmpeg")
            .args(["-v", "error", "-i"])
            .arg(path)
            .args([
                "-frames:v",
                "1",
                "-f",
                "rawvideo",
                "-pix_fmt",
                "rgb48le",
                "pipe:1",
            ])
            .output()?;
        assert!(frame.status.success());
        let row = &frame.stdout[(height / 2) * width * 6..(height / 2 + 1) * width * 6];
        let levels: BTreeSet<_> = row
            .chunks_exact(6)
            .map(|p| u16::from_le_bytes([p[0], p[1]]))
            .collect();
        assert!(
            levels.len() > 512,
            "Ramp had only {} distinct levels",
            levels.len()
        );
        Ok((frame.stdout, levels.len()))
    };
    let (before, off_levels) = snapshot("original", 602, 112)?;
    let enable =
        json!({"type":"set","operation":{"kind":"crop","intervalMs":450,"confirmations":3}});
    let crop = |edge: &Value| json!({"type":"insets","width":640,"height":128,"left":0,"right":0,"top":12,"bottom":12,"pts":edge["pts"],"epoch":edge["epoch"]});
    request(enable.clone())?;
    let old = request(json!({"type":"sample"}))?;
    request(json!({"type":"clear","kind":"crop"}))?;
    request(enable)?;
    let edge = request(json!({"type":"sample"}))?;
    assert_eq!(edge["pts"], old["pts"]);
    assert_ne!(edge["epoch"], old["epoch"]);
    assert_eq!(request(crop(&old))?, false);
    assert_eq!(options(), original);
    assert!(request(crop(&edge))?.is_null());
    assert_eq!(request(crop(&edge))?, false);
    request(json!({"type":"set","operation":{"kind":"resample","kernel":"mitchell"}}))?;
    assert_eq!(
        options(),
        ["display-resample", "mitchell", "yes", "640x104+0+12"]
    );
    let (_, active_levels) = snapshot("filtered", 640, 104)?;
    // Drain the VO restart caused by changing the rectangle. A redraw is
    // still the same detector epoch and must keep the cropped picture.
    let sample = || -> Result<Value, Box<dyn std::error::Error>> {
        let start = Instant::now();
        loop {
            let frame = request(json!({"type":"sample"}))?;
            if !frame.is_null() {
                return Ok(frame);
            }
            assert!(
                start.elapsed() < Duration::from_secs(8),
                "No edge profile after restart"
            );
            std::thread::sleep(Duration::from_millis(20));
        }
    };
    let redrawn = sample()?;
    assert_eq!(redrawn["epoch"], edge["epoch"]);
    assert_eq!(options()[3], "640x104+0+12");
    request(json!({"type":"clear","kind":"resample"}))?;
    request(json!({"type":"clear","kind":"crop"}))?;
    assert_eq!(options(), original);
    let (after, restored_levels) = snapshot("restored", 602, 112)?;
    assert_eq!(before.len(), after.len());
    assert!(
        before == after,
        "Disabling filters changed the original high-depth pixels"
    );
    request(json!({"type":"set","operation":{"kind":"crop","intervalMs":450,"confirmations":3}}))?;
    let prior = sample()?;
    assert!(request(crop(&prior))?.is_null());
    snapshot("before-seek", 640, 104)?;
    let pending = sample()?;
    player.seek(3.0)?;
    let arrived = sample()?;
    assert_ne!(arrived["epoch"], pending["epoch"]);
    assert!((arrived["pts"].as_f64().unwrap() - 3.0).abs() <= 1.0 / 12.0);
    assert_eq!(request(crop(&pending))?, false);
    assert_eq!(options(), original);
    snapshot("after-seek", 602, 112)?;
    request(json!({"type":"clear","kind":"crop"}))?;
    println!(
        "Ramp levels: original {off_levels}, active {active_levels}, restored {restored_levels}; original RGB48 frame and options restored exactly"
    );
    player.open_protected_at(movie.to_str().unwrap(), 0.0, false, None, None)?;
    let start = Instant::now();
    loop {
        let state = player.status();
        if state.track_revision != 0
            && state.track_revision != revision
            && state.position.is_some_and(|p| p > 0.15)
        {
            break;
        }
        assert!(
            start.elapsed() < Duration::from_secs(8),
            "Protected source did not open"
        );
        std::thread::sleep(Duration::from_millis(20));
    }
    assert_eq!(
        player.property(c"foreground-mask-protected").as_deref(),
        Some("yes")
    );
    assert!(
        player.property(c"video-edge-profile").is_none(),
        "Protected pixels reached the raw VO probe"
    );
    Ok(())
}
