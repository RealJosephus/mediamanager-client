#![cfg(windows)]

mod common;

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

impl Surface {
    fn new() -> Self {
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
    let path = std::env::var("NATIVE_MEDIA_FIXTURE")?;
    let surface = Surface::new();
    let player = NativePlayer::attach(surface.handle(), true)?;
    player.open(&path)?;
    let green = |p: [u8; 3]| p[1] > 170 && p[0] < 60 && p[2] < 60;
    until(
        "The native desktop did not present decoded green pixels",
        || {
            let s = player.status();
            s.video_output.as_deref() == Some("gpu-next")
                && s.width == Some(128)
                && s.height == Some(72)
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
    println!(
        "version={:?}, status={:?}, center={:?}, top={:?}",
        player.version(),
        player.status(),
        surface.pixel(120, 120),
        surface.pixel(120, 8)
    );
    player.stop()?;
    until("Native playback remained active", || player.status().idle);
    let start = Instant::now();
    drop(player);
    assert!(start.elapsed() < Duration::from_secs(2));
    assert!(unsafe { GetWindow(surface.0, GW_CHILD) }.is_null());
    drop(surface);
    check_subtitle_seeks()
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
