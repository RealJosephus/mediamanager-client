#![cfg(windows)]

mod common;
#[path = "filters/win32.rs"]
mod playback_filter_tests;

use mediamanager_native_playback::{NativePlayer, TrackKind};
use raw_window_handle::{RawWindowHandle, Win32WindowHandle, WindowHandle};
use std::num::NonZeroIsize;
use std::ptr::{null, null_mut};
use std::time::{Duration, Instant};
use windows_sys::Win32::Foundation::{HWND, POINT};
use windows_sys::Win32::Graphics::Gdi::{ClientToScreen, GetDC, GetPixel, ReleaseDC, UpdateWindow};
use windows_sys::Win32::System::LibraryLoader::GetModuleHandleW;
use windows_sys::Win32::UI::WindowsAndMessaging::*;
use windows_sys::w;

struct Surface(HWND);

// GetPixel samples the visible desktop. Only one test window may cover it at a time.
static DISPLAY: std::sync::Mutex<()> = std::sync::Mutex::new(());

impl Surface {
    fn new() -> Self {
        // Screen DC samples use physical pixels, including on scaled Windows desktops.
        unsafe { SetProcessDPIAware() };
        let hwnd = unsafe {
            CreateWindowExW(
                WS_EX_TOPMOST,
                w!("STATIC"),
                w!("MediaManager pixel test"),
                WS_POPUP | WS_VISIBLE | WS_CLIPCHILDREN,
                60,
                60,
                320,
                180,
                null_mut(),
                null_mut(),
                GetModuleHandleW(null()),
                null(),
            )
        };
        assert!(!hwnd.is_null(), "Cannot create the video parent window");
        unsafe {
            UpdateWindow(hwnd);
        }
        Self(hwnd)
    }

    fn handle(&self) -> WindowHandle<'_> {
        let hwnd = NonZeroIsize::new(self.0 as isize).unwrap();
        // This Surface retains the HWND until the player and its D3D11 child have been destroyed.
        unsafe { WindowHandle::borrow_raw(RawWindowHandle::Win32(Win32WindowHandle::new(hwnd))) }
    }

    fn pixel(&self, x: i32, y: i32) -> [u8; 3] {
        let mut point = POINT { x, y };
        let rgb = unsafe {
            assert_ne!(ClientToScreen(self.0, &mut point), 0);
            let dc = GetDC(null_mut());
            assert!(!dc.is_null());
            let value = GetPixel(dc, point.x, point.y);
            ReleaseDC(null_mut(), dc);
            value
        };
        [rgb as u8, (rgb >> 8) as u8, (rgb >> 16) as u8]
    }
}

impl Drop for Surface {
    fn drop(&mut self) {
        unsafe {
            DestroyWindow(self.0);
        }
    }
}

fn until(description: &str, mut check: impl FnMut() -> bool) {
    let start = Instant::now();
    loop {
        let mut event = MSG::default();
        unsafe {
            while PeekMessageW(&mut event, null_mut(), 0, 0, PM_REMOVE) != 0 {
                TranslateMessage(&event);
                DispatchMessageW(&event);
            }
        }
        if check() {
            return;
        }
        assert!(start.elapsed() < Duration::from_secs(15), "{description}");
        std::thread::sleep(Duration::from_millis(20));
    }
}

#[test]
fn embeds_d3d11_video_resizes_and_releases_the_hwnd() -> Result<(), Box<dyn std::error::Error>> {
    let _display = DISPLAY.lock().unwrap_or_else(|e| e.into_inner());
    let path = std::env::var("NATIVE_MEDIA_FIXTURE")?;
    let surface = Surface::new();
    let mut player = NativePlayer::attach(surface.handle(), true)?;
    common::timeline::check(&mut player)?;
    player.open(&path)?;
    let mut previous_position = None;
    let green = |p: [u8; 3]| p[1] > 170 && p[0] < 60 && p[2] < 60;
    until(
        "The native desktop did not resume and present decoded green pixels",
        || {
            let s = player.status();
            let advancing = previous_position
                .zip(s.position)
                .is_some_and(|(previous, current)| current > previous);
            previous_position = s.position;
            s.video_output.as_deref() == Some("gpu-next")
                && s.width == Some(128)
                && s.height == Some(72)
                && !s.paused
                && advancing
                && green(surface.pixel(160, 90))
        },
    );
    let stats = player.statistics();
    assert_eq!(stats.output.as_deref(), Some("gpu-next"));
    assert_eq!(stats.context.as_deref(), Some("d3d11"));
    assert_eq!(stats.video_codec.as_deref(), Some("ffv1"));
    assert_eq!((stats.width, stats.height), (Some(128), Some(72)));
    player.set_paused(true)?;
    player.seek(2.0)?;
    until("The frame-accurate pause and seek did not settle", || {
        let s = player.status();
        s.paused && s.position.is_some_and(|p| (p - 2.0).abs() < 0.1)
    });
    unsafe {
        assert_ne!(
            SetWindowPos(
                surface.0,
                null_mut(),
                0,
                0,
                240,
                240,
                SWP_NOMOVE | SWP_NOZORDER
            ),
            0
        );
    }
    until("The native video child did not follow its parent", || {
        green(surface.pixel(120, 120)) && surface.pixel(120, 8).iter().all(|v| *v < 25)
    });
    let revision = common::check_foreground_movie(
        &mut player,
        |label, check| until(label, check),
        |x, y| {
            let pixel = surface.pixel(i32::from(x), i32::from(y));
            pixel[0] > 170 && pixel[1] < 70 && pixel[2] > 170
        },
    )?;
    println!(
        "version={:?}, status={:?}, center={:?}, top={:?}",
        player.version(),
        player.status(),
        surface.pixel(120, 120),
        surface.pixel(120, 8)
    );
    player.stop()?;
    until("Native playback remained active", || player.status().idle);
    assert!(
        player
            .update_foreground_mask(revision, r#"{"type":"clear"}"#)
            .is_err()
    );
    let start = Instant::now();
    drop(player);
    assert!(start.elapsed() < Duration::from_secs(2));
    assert!(unsafe { GetWindow(surface.0, GW_CHILD) }.is_null());
    drop(surface);
    check_subtitle_seeks()
}

#[test]
fn renders_selected_shader_on_sdr_frames_and_bypasses_hdr() -> Result<(), Box<dyn std::error::Error>>
{
    let _display = DISPLAY.lock().unwrap_or_else(|e| e.into_inner());
    let dir = tempfile::tempdir()?;
    let surface = Surface::new();
    let player = NativePlayer::attach(surface.handle(), true)?;
    let open =
        |transfer: &str, primaries: &str, matrix: &str| -> Result<(), Box<dyn std::error::Error>> {
            let movie = dir.path().join(format!("{transfer}.mkv"));
            // Tag decoded frames as well as the stream. geq otherwise drops the
            // transfer metadata and recent FFmpeg versions encode untagged SDR.
            let pattern = format!(
                "nullsrc=s=64x36:r=2:d=2,geq=lum='if(lt(mod(X+Y,8),4),54,195)':cb=128:cr=128,\
            setparams=color_trc={transfer}:color_primaries={primaries}:colorspace={matrix}"
            );
            let status = std::process::Command::new("ffmpeg")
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
                    "-color_trc",
                    transfer,
                    "-color_primaries",
                    primaries,
                    "-colorspace",
                    matrix,
                ])
                .arg(&movie)
                .status()?;
            assert!(
                status.success(),
                "Cannot generate shader fixture {transfer}"
            );
            player.open_at(movie.to_str().unwrap(), 0.0, true)?;
            Ok(())
        };
    open("bt709", "bt709", "bt709")?;
    let stripes = || surface.pixel(82, 82)[0] < 100 && surface.pixel(92, 92)[0] > 150;
    until("The paused SDR stripes did not reach gpu-next", || {
        let s = player.status();
        s.paused && s.video_shader_available && stripes()
    });
    let sample = || {
        let mut pixels = Vec::new();
        for y in (11..175).step_by(59) {
            for x in (13..315).step_by(79) {
                pixels.push(surface.pixel(x, y)[0]);
            }
        }
        pixels
    };
    let baseline = sample();
    let difference = || {
        let total: u32 = baseline
            .iter()
            .zip(sample())
            .map(|(a, b)| u32::from(a.abs_diff(b)))
            .sum();
        f64::from(total) / baseline.len() as f64
    };
    let revision = player.status().track_revision;
    let fsr = r#"{"pluginId":"shader-pack","assets":["glsl/FSR.glsl"]}"#;
    let off = r#"{"pluginId":"","assets":[]}"#;
    let missing = r#"{"pluginId":"shader-pack","assets":["glsl/missing.glsl"]}"#;
    assert!(
        player
            .set_video_shaders(revision + 1, fsr, dir.path())
            .is_err()
    );
    assert!(
        player
            .set_video_shaders(revision, missing, dir.path())
            .is_err()
    );
    player.set_video_shaders(revision, fsr, dir.path())?;
    let mut fsr_difference = 0.0;
    until("FSR did not change the displayed SDR frame", || {
        fsr_difference = difference();
        stripes() && fsr_difference > 2.0
    });
    player.set_video_shaders(revision, off, dir.path())?;
    until(
        "Disabling shaders did not restore the decoded frame",
        || difference() <= 1.0,
    );
    println!("FSR / direct mean displayed byte difference: {fsr_difference:.2}");
    for (transfer, gamma) in [("smpte2084", "pq"), ("arib-std-b67", "hlg")] {
        open(transfer, "bt2020", "bt2020nc")?;
        until(
            "The decoded HDR replacement did not reach the output",
            || {
                let s = player.status();
                s.track_revision != 0
                    && s.track_revision != revision
                    && s.paused
                    && player.statistics().transfer.as_deref() == Some(gamma)
            },
        );
        let hdr = player.status();
        assert!(!hdr.video_shader_available, "{gamma}");
        assert!(
            player
                .set_video_shaders(hdr.track_revision, fsr, dir.path())
                .is_err()
        );
    }
    Ok(())
}

fn check_subtitle_seeks() -> Result<(), Box<dyn std::error::Error>> {
    let surface = Surface::new();
    let mut player = NativePlayer::attach(surface.handle(), true)?;
    for fixture in ["NATIVE_TRACK_FIXTURE", "NATIVE_UNINDEXED_TRACK_FIXTURE"] {
        let movie = std::env::var(fixture)?;
        let check = |player: &mut NativePlayer<WindowHandle<'_>>, seconds, enabled, step: &str| {
            until(&format!("{fixture}: {step} at {seconds} seconds"), || {
                common::paused_track_frame(player, seconds, enabled, |x, y, rgb| {
                    surface
                        .pixel(i32::from(x), i32::from(y))
                        .iter()
                        .zip(rgb)
                        .all(|(a, b)| a.abs_diff(b) < 30)
                })
            });
        };
        player.open_at_with_tracks(&movie, 18.0, true, Some(2), Some(2))?;
        check(&mut player, 18.0, true, "opening with subtitles");
        player.seek(2.0)?;
        check(&mut player, 2.0, true, "seeking back");
        player.open_at_with_tracks(&movie, 18.0, true, Some(2), Some(0))?;
        check(&mut player, 18.0, false, "opening without subtitles");
        player.select_track(player.status().track_revision, TrackKind::Subtitle, 2)?;
        check(
            &mut player,
            18.0,
            true,
            "enabling subtitles after reopening",
        );
    }
    Ok(())
}
