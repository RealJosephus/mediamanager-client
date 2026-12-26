use mediamanager_native_playback::NativePlayer;

pub mod timeline;

// The landscape portrait occupies the left of the original frame and the right after the cut.
pub fn check_foreground_movie<S>(
    player: &mut NativePlayer<S>,
    until: impl Fn(&str, &mut dyn FnMut() -> bool),
    magenta: impl Fn(i16, i16) -> bool,
) -> Result<u64, Box<dyn std::error::Error>> {
    let path = std::env::var("NATIVE_MASK_FIXTURE")?;
    let directory = std::path::Path::new(&path)
        .parent()
        .ok_or("Missing fixture directory")?;
    player.set_mask_directory(directory.join("VideoMasks"));
    player.open_at(&path, 1.0, true)?;
    until(
        "The portrait did not open on a mask-capable GPU",
        &mut || {
            let s = player.status();
            s.paused
                && s.position.is_some_and(|p| (p - 1.0).abs() < 0.1)
                && s.video_mask_providers
                    .iter()
                    .any(|id| id == "mask-mediapipe-selfie")
        },
    );
    let revision = player.status().track_revision;
    let decoder = player.hardware_decoder();
    println!(
        "Foreground portrait decoder {decoder:?}, renderer {:?}",
        player.statistics().context
    );
    if let Ok(expected) = std::env::var("NATIVE_MASK_HWDEC") {
        assert_eq!(decoder.as_deref(), Some(expected.as_str()));
    }
    let fixture: serde_json::Value = serde_json::from_str(include_str!(
        "../../../../../tests/native/foreground-mask-fixture.json"
    ))?;
    let config = &fixture["configuration"];
    let mut invalid = config.clone();
    invalid["modelAsset"] = "../other.tflite".into();
    assert!(
        player
            .update_foreground_mask(revision, &invalid.to_string())
            .is_err()
    );
    player.update_foreground_mask(revision, &config.to_string())?;
    // The top strip is in the letterbox and must remain visible through both poses.
    let rows: Vec<_> = [4, 111]
        .map(|y| {
            serde_json::json!({"start":0,"end":10,"fromX":0,"toX":0,"y":y,
        "color":0xff00ff,"text":"█".repeat(64)})
        })
        .into();
    let scene = serde_json::json!({"type":"scene","width":240,"height":240,"font":24,"cues":rows});
    player.update_foreground_mask(revision, &scene.to_string())?;
    let ink = |x: i16, y: i16| (0i16..5).any(|dx| magenta(x + dx, y));
    until(
        "Native comments did not clear the foreground or preserve the letterbox",
        &mut || ink(75, 15) && !ink(70, 125) && ink(170, 125),
    );
    player.seek(3.0)?;
    until("Seek retained the old silhouette", &mut || {
        ink(75, 15) && ink(70, 125) && !ink(170, 125)
    });
    player.update_foreground_mask(revision, r#"{"type":"clear"}"#)?;
    until(
        "The comment texture survived disabling its layer",
        &mut || !ink(75, 15) && !ink(70, 125),
    );
    player.update_foreground_mask(revision, &config.to_string())?;
    player.update_foreground_mask(revision, &scene.to_string())?;
    until("The comment layer did not reopen", &mut || ink(75, 15));
    player.open_protected_at(&path, 1.0, true, None, None)?;
    until(
        "Protected playback did not discard the old comment layer",
        &mut || {
            let s = player.status();
            s.track_revision != 0
                && s.track_revision != revision
                && s.paused
                && s.position.is_some_and(|p| (p - 1.0).abs() < 0.1)
                && s.video_mask_providers.is_empty()
                && !ink(75, 15)
        },
    );
    let protected = player.status().track_revision;
    assert!(
        player
            .update_foreground_mask(protected, &config.to_string())
            .is_err()
    );
    assert!(
        player
            .update_foreground_mask(protected, &scene.to_string())
            .is_err()
    );
    Ok(protected)
}

// The English track draws on the left and the French track draws three other markers.
pub fn paused_track_frame<S>(
    player: &mut NativePlayer<S>,
    seconds: f64,
    enabled: bool,
    matches: impl Fn(i16, i16, [u8; 3]) -> bool,
) -> bool {
    if let Some(error) = player.take_error() {
        panic!("Native playback failed: {error}");
    }
    let state = player.status();
    let green = [0, 255, 0];
    let blue = [0, 0, 255];
    let magenta = [255, 0, 255];
    state.track_revision != 0
        && state.seekable
        && state.paused
        // Both fixture targets are exact frame boundaries at 12 fps.
        // A one-frame advance used to pass the clock check.
        && state.position.is_some_and(|t| (t - seconds).abs() < 0.5 / 12.0)
        && matches(40, 32, green)
        && matches(240, 32, if enabled { blue } else { green })
        && matches(
            240,
            80,
            if enabled && seconds < 3.0 {
                blue
            } else {
                green
            },
        )
        && matches(
            160,
            128,
            if enabled && seconds >= 6.0 {
                magenta
            } else {
                green
            },
        )
}
