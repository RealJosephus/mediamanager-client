#![cfg(target_os = "linux")]

use mediamanager_native_playback::NativePlayer;
use raw_window_handle::{RawWindowHandle, WindowHandle, XcbWindowHandle};
use std::error::Error;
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
}

fn until(description: &str, mut condition: impl FnMut() -> bool) {
    let start = Instant::now();
    while !condition() {
        assert!(start.elapsed() < Duration::from_secs(12), "{description}");
        sleep(Duration::from_millis(25));
    }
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
        assert_eq!((stats.width, stats.height), (Some(128), Some(72)));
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
        surface
            .connection
            .configure_window(id, &ConfigureWindowAux::new().width(320).height(180))?
            .check()?;
    }
    assert!(player.seek(f64::NAN).is_err());
    player.open(&format!("{file}.missing"))?;
    until("missing media did not report an asynchronous error", || {
        player.take_error().is_some()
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
    Ok(())
}
