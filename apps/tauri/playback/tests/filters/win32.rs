use super::*;
use serde_json::{Value, json};
use std::process::Command;
use windows_sys::Win32::Graphics::Gdi::{GetDeviceCaps, VREFRESH};

// Other players in this binary reuse mpv's log path. Preserve this VO's
// diagnostics after the player releases its log and before the next test.
struct FilterLog;

impl Drop for FilterLog {
    fn drop(&mut self) {
        if let Some(path) = std::env::var_os("MEDIAMANAGER_MPV_LOG") {
            let path = std::path::PathBuf::from(path);
            if let Err(error) = std::fs::copy(&path, path.with_extension("filters.log")) {
                eprintln!("Could not preserve the filter log: {error}");
            }
        }
    }
}

#[test]
fn filters_measure_ten_bit_picture_crop_and_display_mixing()
-> Result<(), Box<dyn std::error::Error>> {
    let _display = DISPLAY.lock().unwrap_or_else(|e| e.into_inner());
    let dir = tempfile::tempdir()?;
    let movie = dir.path().join("10-bit bars.mkv");
    let surface = Surface::new();
    let refresh = unsafe {
        let dc = GetDC(surface.0);
        let hz = GetDeviceCaps(dc, VREFRESH as i32);
        ReleaseDC(surface.0, dc);
        hz
    };
    // A perfectly aligned integer cadence can legitimately produce only original levels with oversample.
    let fps = [24, 25, 23, 15]
        .into_iter()
        .find(|rate| refresh > *rate && refresh % rate != 0)
        .unwrap_or(24);
    let pattern = format!(
        "nullsrc=s=256x192:r={fps}:d=50,format=yuv420p10le,geq=lum='if(between(Y,34,157),if(mod(N,2),800,160),64)':cb=512:cr=512"
    );
    assert!(
        Command::new("ffmpeg")
            .args([
                "-loglevel",
                "error",
                "-f",
                "lavfi",
                "-i",
                &pattern,
                "-c:v",
                "ffv1",
                "-threads",
                "1",
                "-colorspace",
                "bt709",
                "-color_trc",
                "bt709",
                "-color_primaries",
                "bt709"
            ])
            .arg(&movie)
            .status()?
            .success()
    );
    let _log = FilterLog;
    let player = NativePlayer::attach(surface.handle(), true)?;
    player.open_at(movie.to_str().unwrap(), 0.0, false)?;
    until("The alternating source did not open", || {
        player.status().position.is_some_and(|p| p > 0.15)
    });
    let state = player.status();
    println!(
        "Filter device capabilities for {fps} fps on {refresh} Hz: {:?}",
        state.playback_filters
    );
    let revision = state.track_revision;
    let request = |command: Value| -> Result<Value, Box<dyn std::error::Error>> {
        Ok(serde_json::from_str(
            &player.playback_filter(revision, &command.to_string())?,
        )?)
    };
    assert!(request(json!({"type":"sample"})).is_err());
    // Change the phase of each reconfiguration relative to presentation.
    // A redraw must not consume the wakeup for the first new frame.
    for cadence in [450, 293, 371] {
        request(
            json!({"type":"set","operation":{"kind":"crop","intervalMs":cadence,"confirmations":3}}),
        )?;
        // Sample at the declared cadence while continuing to dispatch the child
        // HWND's messages. Opening the decoder alone does not guarantee a present.
        let mut profiles = Vec::<Value>::new();
        let mut next = Instant::now();
        until("Missing three distinct displayed source frames", || {
            if Instant::now() < next {
                return false;
            }
            next = Instant::now() + Duration::from_millis(cadence);
            let frame = request(json!({"type":"sample"})).expect("Sampling source edges");
            if frame.is_null() {
                return false;
            }
            if let Some(previous) = profiles.last() {
                if previous["epoch"] != frame["epoch"] {
                    profiles.clear();
                } else if previous["pts"] == frame["pts"] {
                    return false;
                }
            }
            profiles.push(frame);
            profiles.len() == 3
        });
        let mut y = 0;
        for frame in &profiles {
            assert_eq!(
                (frame["width"].as_u64(), frame["height"].as_u64()),
                (Some(256), Some(192))
            );
            let rows = frame["rows"].as_array().unwrap();
            let edge = |row: &Value| row.as_u64().unwrap() > 16;
            let top = rows.iter().position(edge).unwrap();
            let bottom = rows.iter().rev().position(edge).unwrap();
            y = top.min(bottom) * 192 / rows.len();
            assert_eq!(y, 34, "Measured top/bottom bins {top}/{bottom} in {rows:?}");
            println!(
                "Frame {} epoch {}: bars {top}/{bottom}",
                frame["pts"], frame["epoch"]
            );
        }
        let profile = profiles.last().unwrap();
        let lit = |x, y| surface.pixel(x, y)[0] > 16;
        until("The uncropped source never reached the display", || {
            lit(160, 90)
        });
        assert!(
            !lit(23, 90),
            "The original 4:3 image should have a pillarbox on this display"
        );
        let result = request(
            json!({"type":"insets","left":0,"right":0,"top":y,"bottom":y,"width":256,"height":192,"pts":profile["pts"],"epoch": profile["epoch"]}),
        )?;
        assert!(
            result.is_null(),
            "The displayed crop was rejected: {result}"
        );
        until(
            "Cropping did not expand the active picture on D3D11",
            || lit(23, 90) && lit(296, 90) && lit(160, 90),
        );
        let sampled_at = profile["pts"].as_f64().unwrap();
        until("The cropped picture never advanced", || {
            request(json!({"type":"sample"})).expect("Sampling the cropped display")["pts"]
                .as_f64()
                .is_some_and(|pts| pts > sampled_at + 0.1)
        });
        request(json!({"type":"clear","kind":"crop"}))?;
        until("The original source rectangle was not restored", || {
            !lit(23, 90) && !lit(296, 90) && lit(160, 90)
        });
        println!(
            "10-bit 256x192 at {cadence}ms: hard bars measured at {y} px per edge; side pixels uncovered and restored."
        );
    }

    let levels = |period: Duration| {
        let start = Instant::now();
        let mut pixels = Vec::new();
        while start.elapsed() < period {
            let mut msg = MSG::default();
            unsafe {
                while PeekMessageW(&mut msg, null_mut(), 0, 0, PM_REMOVE) != 0 {
                    TranslateMessage(&msg);
                    DispatchMessageW(&msg);
                }
            }
            pixels.push(surface.pixel(160, 90)[0]);
            std::thread::sleep(Duration::from_millis(4));
        }
        pixels
    };
    let original = levels(Duration::from_millis(2200));
    let low = *original.iter().min().unwrap();
    let high = *original.iter().max().unwrap();
    assert!(
        high > low + 60,
        "Alternating source did not reach the display: {original:?}"
    );
    let intermediate = |samples: &[u8]| {
        samples
            .iter()
            .filter(|v| **v > low + 8 && **v < high - 8)
            .count()
    };
    assert_eq!(intermediate(&original), 0);
    for kernel in ["oversample", "mitchell"] {
        request(json!({"type":"set","operation":{"kind":"resample","kernel":kernel}}))?;
        until(
            "gpu-next never mixed multiple display-synced frames",
            || request(json!({"type":"mixing"})).ok() == Some(json!(true)),
        );
        let start = Instant::now();
        let mut mixed = levels(Duration::from_millis(3200));
        while intermediate(&mixed) < 2 && start.elapsed() < Duration::from_secs(10) {
            mixed.extend(levels(Duration::from_millis(600)));
        }
        let count = intermediate(&mixed);
        assert!(
            count >= 2,
            "{kernel}: no interpolated levels between {low} and {high}: {mixed:?}"
        );
        println!(
            "{kernel}: {count}/{} display samples between original levels {low} and {high}",
            mixed.len()
        );
    }
    request(json!({"type":"clear","kind":"resample"}))?;
    // mpv and DWM can already have mixed frames queued for presentation when the command returns.
    let mut saw_low = false;
    let mut saw_high = false;
    until(
        "The display did not return to both unmixed levels after disabling interpolation",
        || {
            let v = surface.pixel(160, 90)[0];
            saw_low |= v.abs_diff(low) <= 3;
            saw_high |= v.abs_diff(high) <= 3;
            saw_low && saw_high
        },
    );
    let restored = levels(Duration::from_millis(2000));
    assert!(
        restored
            .iter()
            .all(|v| v.abs_diff(low) <= 3 || v.abs_diff(high) <= 3),
        "Unexpected restored display levels {restored:?}"
    );
    println!("Off: 0/{} intermediate samples", restored.len());
    assert!(
        player
            .playback_filter(revision + 1, r#"{"type":"sample"}"#)
            .is_err()
    );
    request(json!({"type":"set","operation":{"kind":"resample","kernel":"mitchell"}}))?;
    player.open_protected_at(movie.to_str().unwrap(), 0.0, false, None, None)?;
    until("The protected replacement did not display", || {
        let state = player.status();
        state.track_revision != 0
            && state.track_revision != revision
            && state.position.is_some_and(|p| p > 0.15)
    });
    let protected = player.status();
    assert!(protected.playback_filters.is_empty());
    assert!(
        player
            .playback_filter(protected.track_revision, r#"{"type":"sample"}"#)
            .is_err()
    );
    assert!(
        player
            .playback_filter(
                protected.track_revision,
                r#"{"type":"set","operation":{"kind":"resample","kernel":"mitchell"}}"#
            )
            .is_err()
    );
    let protected_levels = levels(Duration::from_millis(1500));
    assert!(protected_levels.iter().any(|v| *v >= high - 8));
    assert_eq!(intermediate(&protected_levels), 0);
    println!("Protected replacement: original display levels, no eligible operations");
    Ok(())
}
