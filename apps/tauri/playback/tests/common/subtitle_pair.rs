//! Check the decoder's two independent subtitle planes before any UI policy.
//! Read the mapped X11 display, including positioned ASS drawings and bitmap cues.
use super::{ImageFormat, Surface, until};
use libmpv2_sys as mpv;
use std::error::Error;
use std::ffi::{CStr, CString};
use std::path::{Path, PathBuf};
use std::ptr::{self, NonNull};
use x11rb::protocol::xproto::ConnectionExt;

struct Player(NonNull<mpv::mpv_handle>);

impl Drop for Player {
    fn drop(&mut self) {
        unsafe { mpv::mpv_terminate_destroy(self.0.as_ptr()) };
    }
}

fn success(result: i32) {
    assert!(result >= 0, "libmpv: {}", mpv::mpv_error_str(result));
}

impl Player {
    fn option(&self, key: &str, value: &str) {
        let key = CString::new(key).unwrap();
        let value = CString::new(value).unwrap();
        success(unsafe {
            mpv::mpv_set_option_string(self.0.as_ptr(), key.as_ptr(), value.as_ptr())
        });
    }

    fn run(&self, args: &[&str]) {
        let words: Vec<_> = args.iter().map(|arg| CString::new(*arg).unwrap()).collect();
        let mut command: Vec<_> = words.iter().map(|word| word.as_ptr()).collect();
        command.push(ptr::null());
        success(unsafe { mpv::mpv_command(self.0.as_ptr(), command.as_mut_ptr()) });
    }

    fn get(&self, key: &str) -> Option<String> {
        let key = CString::new(key).unwrap();
        let raw =
            NonNull::new(unsafe { mpv::mpv_get_property_string(self.0.as_ptr(), key.as_ptr()) })?;
        let text = unsafe { CStr::from_ptr(raw.as_ptr()) }
            .to_string_lossy()
            .into_owned();
        unsafe { mpv::mpv_free(raw.as_ptr().cast()) };
        Some(text)
    }

    fn rows(&self) -> u32 {
        let rows = self.get("sub-layout-rows").unwrap().parse::<u32>().unwrap();
        assert!(rows < (1 << 30));
        rows
    }

    fn attach(&self, path: &Path) -> String {
        let before = self.get("track-list/count").unwrap();
        self.run(&["sub-add", path.to_str().unwrap(), "auto"]);
        let key = format!("track-list/{before}");
        assert_eq!(self.get(&format!("{key}/type")).as_deref(), Some("sub"));
        self.get(&format!("{key}/id")).unwrap()
    }
}

fn text_at(surface: &Surface, top: i16) -> usize {
    let image = surface
        .connection
        .get_image(ImageFormat::Z_PIXMAP, surface.id, 0, top, 320, 80, u32::MAX)
        .unwrap()
        .reply()
        .unwrap();
    image
        .data
        .chunks_exact(4)
        .filter(|pixel| pixel[..3].iter().all(|c| *c > 165))
        .count()
}

// The fixture font draws a solid rectangle for A, unlike the system fallback.
// Check the actual paused frame on both sides of the display before and after
// one file-local font update. Reopening must return to the original glyphs.
pub(super) fn check_font_reload(surface: &Surface) -> Result<(), Box<dyn Error>> {
    use base64::{Engine as _, engine::general_purpose::STANDARD};
    use mediamanager_native_playback::{NativePlayer, TrackKind};
    let movie = std::env::var("NATIVE_FONT_MOVIE")?;
    let ttc = std::fs::read(format!("{movie}.ttc"))?;
    let cache = tempfile::tempdir()?;
    let mut player = NativePlayer::attach(surface.handle(), true)?;
    let fills = || {
        let image = surface
            .connection
            .get_image(ImageFormat::Z_PIXMAP, surface.id, 0, 0, 320, 180, u32::MAX)
            .unwrap()
            .reply()
            .unwrap();
        [0, 1].map(|half| {
            let (mut x0, mut x1, mut y0, mut y1, mut count) = (320, 0, 180, 0, 0);
            for (p, pixel) in image.data.chunks_exact(4).enumerate() {
                let (x, y) = (p % 320, p / 320);
                if x / 160 != half || pixel[..3].iter().any(|c| *c < 150) {
                    continue;
                }
                x0 = x0.min(x);
                x1 = x1.max(x);
                y0 = y0.min(y);
                y1 = y1.max(y);
                count += 1;
            }
            if count < 80 {
                return 0.0;
            }
            count as f64 / ((x1 - x0 + 1) * (y1 - y0 + 1)) as f64
        })
    };
    let mut previous = 0;
    for pass in 0..2 {
        player.open_at_with_tracks(&movie, 1.5, true, None, Some(1))?;
        until("font test movie did not open", || {
            assert!(player.take_error().is_none());
            let status = player.status();
            status.paused && status.track_revision != 0 && status.track_revision != previous
        });
        let revision = player.tracks().revision;
        player.select_track(revision, TrackKind::Secondary, 2)?;
        until("missing or stale system fallback glyphs", || {
            fills().iter().all(|f| *f > 0.05 && *f < 0.8)
        });
        if pass == 1 {
            assert!(
                player
                    .subtitle_control(previous, r#"{"action":"applyFonts"}"#)
                    .is_err()
            );
            assert_eq!(std::fs::read_dir(cache.path())?.count(), 0);
            break;
        }
        previous = revision;
        for index in 0..2 {
            for (offset, data, complete) in [(0, &ttc[..7], false), (7, &ttc[7..], true)] {
                let command = serde_json::json!({ "action": "fontChunk", "index": index,
                    "offset": offset, "data": STANDARD.encode(data), "complete": complete });
                player.subtitle_control_in(revision, &command.to_string(), cache.path())?;
            }
        }
        let dir = std::fs::read_dir(cache.path())?.next().unwrap()?.path();
        assert_eq!(std::fs::read_dir(dir.join("fonts"))?.count(), 1);
        assert!(fills().iter().all(|f| *f < 0.8));
        player.subtitle_control(revision, r#"{"action":"applyFonts"}"#)?;
        until(
            "paused ASS decoders did not both receive the font collection",
            || fills().iter().all(|f| *f > 0.9),
        );
        assert!(player.status().paused);
        assert!(
            player
                .status()
                .position
                .is_some_and(|t| (t - 1.5).abs() < 0.1)
        );
    }
    Ok(())
}

pub(super) fn check(surface: &Surface) -> Result<(), Box<dyn Error>> {
    let movie = std::env::var("NATIVE_TRACK_FIXTURE")?;
    let dir = PathBuf::from(std::env::var("NATIVE_TIMELINE_DIR")?);
    let player = Player(NonNull::new(unsafe { mpv::mpv_create() }).ok_or("Cannot create libmpv")?);
    player.option("wid", &surface.id.to_string());
    for (name, value) in [
        ("config", "no"),
        ("vo", "gpu-next"),
        ("gpu-sw", "yes"),
        ("audio", "no"),
        ("osd-level", "0"),
        ("sub-auto", "no"),
        ("pause", "yes"),
        ("sid", "1"),
        ("secondary-sid", "2"),
        // The default secondary override strips ASS drawing instructions.
        ("secondary-sub-ass-override", "no"),
    ] {
        player.option(name, value);
    }
    if let Some(log) = std::env::var_os("MEDIAMANAGER_MPV_LOG") {
        let log = Path::new(&log).with_file_name("subtitle-pair.log");
        player.option("log-file", log.to_str().unwrap());
    }
    success(unsafe { mpv::mpv_initialize(player.0.as_ptr()) });
    player.run(&["loadfile", &movie, "replace", "-1", "start=2"]);
    let red = [0, 0, 255];
    let blue = [255, 0, 0];
    let green = [0, 255, 0];
    let left = || surface.matches(40, 32, red);
    let right = |color| surface.matches(240, 32, color);
    until("missing simultaneous positioned ASS drawings", || {
        left() && right(blue)
    });
    player.run(&["set", "secondary-sub-delay", "4"]);
    player.run(&["seek", "2.25", "absolute+exact"]);
    until("delaying the second ASS track affected the first", || {
        left() && right(green)
    });
    player.run(&["seek", "6.25", "absolute+exact"]);
    until("secondary ASS did not retain its offset after seek", || {
        left() && right(blue) && surface.matches(240, 80, blue) && surface.matches(160, 128, green)
    });
    player.run(&["set", "secondary-sub-delay", "0"]);
    until(
        "restoring secondary ASS timing lost positioned cues",
        || {
            left()
                && right(blue)
                && surface.matches(240, 80, green)
                && surface.matches(160, 128, [255, 0, 255])
        },
    );
    println!("Two embedded ASS drawings survived independent delay and seek");

    for name in ["en.sup", "film.idx"] {
        player.run(&["set", "secondary-sid", "no"]);
        let id = player.attach(&dir.join(name));
        player.run(&["set", "secondary-sid", &id]);
        player.run(&["seek", "2", "absolute+exact"]);
        until(&format!("missing ASS plus {name}"), || {
            left() && right(green) && surface.matches(160, 90, [255; 3])
        });
        if name == "en.sup" {
            for (time, color) in [
                ("7", green),
                ("10", [255; 3]),
                ("7", green),
                ("2", [255; 3]),
            ] {
                player.run(&["seek", time, "absolute+exact"]);
                until(&format!("incorrect external PGS display at {time}"), || {
                    left() && right(green) && surface.matches(160, 90, color)
                });
            }
        }
        player.run(&["set", "secondary-sid", "no"]);
        until(
            "closing the bitmap plane changed the primary drawing",
            || left() && surface.matches(160, 90, green),
        );
        println!("ASS and {name} displayed together at 2 s");
    }

    let srt = dir.join("primary.srt");
    let vtt = dir.join("secondary.vtt");
    std::fs::write(&srt, "1\n00:00:01,000 --> 00:00:08,000\nPrimary line\n\n")?;
    std::fs::write(
        &vtt,
        "WEBVTT\n\n00:00:02.500 --> 00:00:04.500\nSecond line\n\n",
    )?;
    let primary = player.attach(&srt);
    let secondary = player.attach(&vtt);
    player.run(&["set", "sid", &primary]);
    player.run(&["set", "secondary-sub-ass-override", "strip"]);
    player.run(&["set", "secondary-sid", &secondary]);
    for (time, both) in [("3", true), ("5", false), ("3.5", true), ("1.5", false)] {
        player.run(&["seek", time, "absolute+exact"]);
        until(
            "SRT and WebVTT did not follow their own cue boundaries",
            || (text_at(surface, 0) > 10) == both && text_at(surface, 100) > 10,
        );
    }
    assert_eq!(player.get("pause").as_deref(), Some("yes"));
    println!("SRT and WebVTT followed unequal cue boundaries in both seek directions");
    collisions(surface, &player, &dir);
    gap_seek(surface, &player, &dir)?;
    performance(surface, &player);
    teletext(surface, &player, Path::new(&movie));
    arib(surface, &player, Path::new(&movie));
    closed_captions(surface, &player, Path::new(&movie));
    documents(surface, &player, Path::new(&movie));
    Ok(())
}

// Use the very same multiplex as the Web player. Page 888 is a double
// height red subtitle, 234 is cyan SDH and 100 is a green programme guide.
fn teletext(surface: &Surface, player: &Player, movie: &Path) {
    let path = movie.with_file_name("teletext.ts");
    player.run(&[
        "loadfile",
        path.to_str().unwrap(),
        "replace",
        "-1",
        "pause=yes,start=1.5,sid=1,secondary-sid=2",
    ]);
    until("missing independently selectable Teletext pages", || {
        player.get("track-list/2/title").as_deref() == Some("Teletext 234")
    });
    let property = |index: i32, name: &str| player.get(&format!("track-list/{index}/{name}"));
    assert_eq!(player.get("track-list/count").as_deref(), Some("3"));
    assert_eq!(property(1, "title").as_deref(), Some("Teletext 888"));
    assert_eq!(property(1, "lang").as_deref(), Some("eng"));
    assert_eq!(property(2, "lang").as_deref(), Some("fra"));
    assert_eq!(property(2, "hearing-impaired").as_deref(), Some("yes"));
    let pid_index = property(1, "ff-index").expect("original PID stream index");
    assert_eq!(property(2, "ff-index").unwrap(), pid_index);
    let inspect = |time: f64, red: bool, cyan: bool| {
        let mut counts = [0; 3];
        let context = format!("Teletext at {time}s red={red} cyan={cyan}");
        until(&context, || {
            counts = [0; 3];
            for [b, g, r] in frame(surface) {
                if r > 110 && g < 60 && b < 60 {
                    counts[0] += 1;
                }
                if r < 60 && g > 110 && b > 110 {
                    counts[1] += 1;
                }
                if r < 60 && g > 110 && b < 60 {
                    counts[2] += 1;
                }
            }
            player
                .get("time-pos")
                .and_then(|v| v.parse::<f64>().ok())
                .is_some_and(|pts| (pts - time).abs() < 0.1)
                && (if red { counts[0] > 28 } else { counts[0] == 0 })
                && (if cyan { counts[1] > 14 } else { counts[1] == 0 })
                && counts[2] == 0
        });
        println!("{context} {counts:?}");
    };
    inspect(1.5, true, true);
    for (time, red, cyan) in [(5.0, false, false), (8.0, true, true), (3.8, true, false)] {
        player.run(&["seek", &time.to_string(), "absolute+exact"]);
        inspect(time, red, cyan);
    }
    player.run(&["set", "sid", "no"]);
    player.run(&["seek", "1.5", "absolute+exact"]);
    inspect(1.5, false, true);
    player.run(&["set", "sid", "1"]);
    player.run(&["set", "secondary-sub-delay", "3"]);
    player.run(&["seek", "1.5", "absolute+exact"]);
    inspect(1.5, true, false);
    player.run(&["set", "secondary-sub-delay", "0"]);
    player.run(&["seek", "7.5", "absolute+exact"]);
    inspect(7.5, true, true);
    assert_eq!(player.get("pause").as_deref(), Some("yes"));
}

// Both language tags share the same private PID. The first carries a
// green downloaded glyph and an indexed red PNG. The second uses UCS
// and erases its cyan line after a 2-second TIME control.
fn arib(surface: &Surface, player: &Player, movie: &Path) {
    let path = movie.with_file_name("arib.ts");
    let path = path.to_str().unwrap();
    player.run(&[
        "loadfile",
        path,
        "replace",
        "-1",
        "pause=yes,start=0.4,sid=no,secondary-sid=no",
    ]);
    let prop = |n: usize, k: &str| player.get(&format!("track-list/{n}/{k}"));
    until("missing independently selectable ARIB languages", || {
        player.get("path").as_deref() == Some(path)
            && prop(1, "title").as_deref() == Some("ARIB B24 1")
            && prop(2, "title").as_deref() == Some("ARIB B24 4")
    });
    assert_eq!(player.get("track-list/count").as_deref(), Some("3"));
    assert_eq!(prop(1, "lang").as_deref(), Some("jpn"));
    assert_eq!(prop(2, "lang").as_deref(), Some("por"));
    assert_eq!(prop(1, "ff-index").unwrap(), prop(2, "ff-index").unwrap());
    let first = prop(1, "id").unwrap();
    let second = prop(2, "id").unwrap();
    assert_ne!(first, second);
    let seek = |time: f64, japanese: bool, portuguese: bool| {
        let description = format!("ARIB at {time}s Japanese={japanese} Portuguese={portuguese}");
        player.run(&["seek", &time.to_string(), "absolute+exact"]);
        let mut last = None;
        until(&description, || {
            let mut counts = [0; 3];
            for [b, g, r] in frame(surface) {
                if r > 110 && g < 60 && b < 60 {
                    counts[0] += 1;
                }
                if r < 60 && g > 110 && b > 110 {
                    counts[1] += 1;
                }
                if r < 60 && g > 110 && b < 60 {
                    counts[2] += 1;
                }
            }
            if last != Some(counts) {
                println!(
                    "{description} visible {counts:?} at {:?}",
                    player.get("time-pos")
                );
                last = Some(counts);
            }
            player
                .get("time-pos")
                .and_then(|v| v.parse::<f64>().ok())
                .is_some_and(|pts| (pts - time).abs() < 0.1)
                && (if japanese {
                    counts[0] > 4 && counts[2] > 12
                } else {
                    counts[0] == 0 && counts[2] == 0
                })
                && (if portuguese {
                    counts[1] > 10
                } else {
                    counts[1] == 0
                })
        });
    };
    player.run(&["set", "sid", &first]);
    player.run(&["set", "secondary-sid", &second]);
    seek(1.5, true, true);
    seek(3.2, true, false);
    seek(5.0, false, false);
    seek(7.5, true, true);
    player.run(&["set", "sid", "no"]);
    seek(1.5, false, true);
    player.run(&["set", "secondary-sid", &first]);
    player.run(&["set", "sid", &second]);
    player.run(&["set", "sub-delay", "3"]);
    seek(1.5, true, false);
    player.run(&["set", "sub-delay", "0"]);
    seek(7.5, true, true);
    assert_eq!(player.get("pause").as_deref(), Some("yes"));
}

// Read ATSC T.35 from the video packets in both Annex B and avcC. The TS
// announces SERVICE9 in its PMT, whereas MP4 must discover both channels.
fn closed_captions(surface: &Surface, player: &Player, movie: &Path) {
    for name in ["cc.ts", "cc.mp4"] {
        let path = movie.with_file_name(name);
        let path = path.to_str().unwrap();
        player.run(&[
            "loadfile",
            path,
            "replace",
            "-1",
            "pause=yes,start=0.4,sid=no,secondary-sid=no",
        ]);
        let prop = |n: usize, k: &str| player.get(&format!("track-list/{n}/{k}"));
        let find = |name: &str| {
            let count = player.get("track-list/count")?.parse::<usize>().ok()?;
            (0..count).find(|&n| prop(n, "title").as_deref() == Some(name))
        };
        let mut last = String::new();
        until(&format!("missing caption tracks in {name}"), || {
            let tracks = player.get("track-list").unwrap_or_default();
            if tracks != last {
                last = tracks;
                println!("{name} at {:?}: {last}", player.get("time-pos"));
            }
            player.get("path").as_deref() == Some(path)
                && find("CC1").is_some()
                && find("SERVICE9").is_some()
        });
        let first = prop(find("CC1").unwrap(), "id").unwrap();
        let second = prop(find("SERVICE9").unwrap(), "id").unwrap();
        assert_ne!(first, second);
        // A probe that finds CC1 must not display it or override the
        // caller's explicit choice to start with both slots disabled.
        until("broadcast discovery changed the initial selection", || {
            player.get("time-pos").is_some()
                && prop(find("CC1").unwrap(), "selected").as_deref() == Some("no")
                && prop(find("SERVICE9").unwrap(), "selected").as_deref() == Some("no")
        });
        assert_eq!(
            prop(find("SERVICE9").unwrap(), "lang").as_deref(),
            (name == "cc.ts").then_some("spa")
        );
        let seek = |time: f64, red: bool, cyan: bool| {
            let description = format!("{name} at {time}s CC1={red} SERVICE9={cyan}");
            player.run(&["seek", &time.to_string(), "absolute+exact"]);
            let mut counts = [0; 2];
            let mut last = None;
            until(&description, || {
                counts = [0; 2];
                for [b, g, r] in frame(surface) {
                    if r > 110 && g < 60 && b < 60 {
                        counts[0] += 1;
                    }
                    if r < 60 && g > 110 && b > 110 {
                        counts[1] += 1;
                    }
                }
                let current = player.get("time-pos");
                if last != Some(counts) {
                    println!("{description} visible {counts:?} at {current:?}");
                    last = Some(counts);
                }
                current
                    .and_then(|v| v.parse::<f64>().ok())
                    .is_some_and(|pts| (pts - time).abs() < 0.1)
                    && (if red { counts[0] > 28 } else { counts[0] == 0 })
                    && (if cyan { counts[1] > 14 } else { counts[1] == 0 })
            });
            println!("{description} {counts:?}");
        };
        player.run(&["set", "sid", &first]);
        player.run(&["set", "secondary-sid", &second]);
        seek(1.5, true, true);
        seek(3.2, true, false);
        seek(5.0, false, false);
        seek(8.0, true, true);
        player.run(&["set", "sid", "no"]);
        seek(1.5, false, true);
        player.run(&["set", "secondary-sid", &first]);
        player.run(&["set", "sid", &second]);
        seek(7.5, true, true);
        player.run(&["set", "sub-delay", "3"]);
        seek(1.5, true, false);
        player.run(&["set", "sub-delay", "0"]);
        seek(10.5, false, false);
        until("undeclared digital service was not discovered", || {
            find("SERVICE21").is_some()
        });
        let late = prop(find("SERVICE21").unwrap(), "id").unwrap();
        player.run(&["set", "secondary-sid", "no"]);
        player.run(&["set", "sid", &late]);
        seek(10.5, true, false);
        assert_eq!(player.get("track-list/count").as_deref(), Some("4"));
        assert_eq!(player.get("pause").as_deref(), Some("yes"));
    }
}

fn gap_seek(surface: &Surface, player: &Player, dir: &Path) -> Result<(), Box<dyn Error>> {
    let first = dir.join("gap-a.srt");
    let second = dir.join("gap-b.srt");
    std::fs::write(&first, "1\n00:00:00,000 --> 00:00:02,200\nCONVERSATION\n\n")?;
    std::fs::write(
        &second,
        "1\n00:00:00,600 --> 00:00:02,350\nCONVERSATION\n\n2\n00:00:02,400 --> 00:00:04,600\nCONVERSATION\n\n",
    )?;
    let a = player.attach(&first);
    let b = player.attach(&second);
    player.run(&["set", "sub-fix-timing", "no"]);
    player.run(&["set", "sid", &a]);
    player.run(&["set", "secondary-sid", &b]);
    // Both new tracks can redraw at the previous 2 s pause before mpv
    // presents the requested frame. That stacked image also has white
    // pixels below row 110, so it cannot serve as the single-line baseline.
    let seek = |time: &str| {
        let target = time.parse::<f64>().unwrap();
        player.run(&["seek", time, "absolute+exact"]);
        until(&format!("gap seek did not settle at {time}"), || {
            player
                .get("time-pos")
                .and_then(|v| v.parse::<f64>().ok())
                .is_some_and(|pts| (pts - target).abs() < 0.045)
                && player.get("seeking").as_deref() == Some("no")
                && player.get("pause").as_deref() == Some("yes")
        });
    };
    let shape = || {
        let pixels = frame(surface);
        (
            top(&pixels, white),
            pixels.iter().filter(|p| white(p)).count(),
        )
    };
    seek("3");
    until("missing single line after the gap", || {
        let (y, count) = shape();
        y.is_some_and(|y| y > 110) && count > 20
    });
    let alone = shape();
    let alone_rows = player.rows();
    assert_ne!(alone_rows, 0);
    seek("2");
    until("the two plain lines were not stacked", || {
        let (y, count) = shape();
        y.is_some() && y < alone.0 && count > alone.1 * 3 / 2
    });
    let stacked = shape();
    let stacked_rows = player.rows();
    assert_eq!(stacked_rows & alone_rows, alone_rows);
    assert_ne!(stacked_rows, alone_rows);
    for (time, y) in [("2.25", stacked.0), ("2.5", alone.0), ("2.25", stacked.0)] {
        seek(time);
        until(&format!("incorrect caption reservation at {time}"), || {
            let (top, count) = shape();
            let rows = player.rows();
            let exact = if y == stacked.0 {
                // Only the upper line survived. Its expired reservation must
                // not keep the lower comment lanes occupied.
                rows != stacked_rows && rows | alone_rows == stacked_rows
            } else {
                rows == alone_rows
            };
            top == y && count.abs_diff(alone.1) <= 5 && exact
        });
    }
    // At 2.25 the same line had actually overlapped the ended caption.
    // At 2.5 a later line occupies those pixels but never met that caption.
    println!("Verified gap seeks with isolated frame {alone:?} and stacked frame {stacked:?}");
    Ok(())
}

// Real MP4 samples and external documents share the same video clock.
// Verify the text API as well as independently visible, sampled X11 output.
fn documents(surface: &Surface, player: &Player, movie: &Path) {
    let path = movie.with_file_name("documents.mp4");
    let path = path.to_str().unwrap();
    player.run(&[
        "loadfile",
        path,
        "replace",
        "-1",
        "pause=yes,start=0.4,sid=1,secondary-sid=2",
    ]);
    until("missing timed document tracks", || {
        player.get("path").as_deref() == Some(path)
            && player.get("track-list/count").as_deref() == Some("3")
            && player.get("track-list/2/codec").as_deref() == Some("ttml")
    });
    let position = |time: f64| {
        player
            .get("time-pos")
            .and_then(|v| v.parse::<f64>().ok())
            .is_some_and(|pts| (pts - time).abs() < 0.1)
    };
    let at = |time: f64, first: &str, second: &str| {
        let description = format!("MP4 documents at {time}: {first} / {second}");
        player.run(&["seek", &time.to_string(), "absolute+exact"]);
        let mut last = None;
        until(&description, || {
            let item = (
                player.get("sub-text").unwrap_or_default(),
                player.get("secondary-sub-text").unwrap_or_default(),
                frame(surface)
                    .iter()
                    .filter(|p| p[0] > 80 && p[1] > 80 && p[2] > 80)
                    .count(),
            );
            let ok = position(time)
                && item.0.trim() == first
                && item.1.trim() == second
                && (if first.is_empty() && second.is_empty() {
                    item.2 == 0
                } else {
                    item.2 > 5
                });
            if last.as_ref() != Some(&item) {
                println!("{description} visible {item:?}");
                last = Some(item);
            }
            ok
        });
    };
    at(1.5, "First", "Reply");
    at(4.5, "", "");
    at(5.5, "", "Again");
    at(7.5, "Last", "Again");
    at(3.5, "First", "");
    player.run(&["set", "secondary-sub-delay", "3"]);
    at(1.5, "First", "");
    player.run(&["set", "secondary-sub-delay", "0"]);
    at(7.5, "Last", "Again");
    player.run(&["set", "sid", "no"]);
    player.run(&["set", "secondary-sid", "no"]);
    let sami = movie.with_file_name("sides.smi");
    player.run(&["sub-add", sami.to_str().unwrap(), "auto"]);
    until("missing SAMI channels", || {
        player.get("track-list/count").as_deref() == Some("5")
    });
    let track = |i: usize, k: &str| player.get(&format!("track-list/{i}/{k}"));
    assert_eq!(track(3, "title").as_deref(), Some("EnglishVoice"));
    assert_eq!(track(4, "title").as_deref(), Some("FrenchVoice"));
    let en = track(3, "id").unwrap();
    let fr = track(4, "id").unwrap();
    let ttml = movie.with_file_name("regions.dfxp");
    player.run(&["sub-add", ttml.to_str().unwrap(), "auto"]);
    until("missing DFXP", || {
        player.get("track-list/count").as_deref() == Some("6")
    });
    let side = track(5, "id").unwrap();
    let check = |time: f64, expected: [bool; 4]| {
        let description = format!("SAMI and TTML at {time}: red/cyan/yellow/green = {expected:?}");
        player.run(&["seek", &time.to_string(), "absolute+exact"]);
        let mut last = None;
        until(&description, || {
            let mut n = [0; 4];
            let mut left = 320;
            let mut right = 0;
            let mut top = 180;
            let mut bottom = 0;
            let mut opaque = 0;
            for (i, [b, g, r]) in frame(surface).into_iter().enumerate() {
                let x = i % 320;
                let y = i / 320;
                if r > 90 && b < 60 && g < 60 {
                    n[0] += 1;
                }
                if r < 60 && b > 90 && g > 90 {
                    n[1] += 1;
                }
                if r > 90 && b < 60 && g > 90 {
                    n[2] += 1;
                    left = left.min(x);
                    right = right.max(x);
                    top = top.min(y);
                    bottom = bottom.max(y);
                }
                if r < 60 && b < 60 && g > 90 {
                    n[3] += 1;
                }
                if (115..175).contains(&x) && (44..100).contains(&y) && r.max(g).max(b) > 30 {
                    opaque += 1;
                }
            }
            if last != Some(n) {
                println!(
                    "{description} visible {n:?}, vertical bounds ({left}, {top})-({right}, {bottom}), opaque={opaque}"
                );
                last = Some(n);
            }
            position(time)
                && n.iter()
                    .zip(expected)
                    .all(|(&count, visible)| if visible { count > 6 } else { count == 0 })
                && (!expected[2]
                    || (left >= 220 && right < 292 && bottom - top > (right - left) * 2))
                && (!expected[3] || (opaque == 0 && n[3] > 1600))
        });
    };
    player.run(&["set", "sid", &en]);
    player.run(&["set", "secondary-sid", &fr]);
    check(1.5, [true, true, false, false]);
    assert!(
        player
            .get("sub-text")
            .unwrap()
            .contains("Host\nNorth & South")
    );
    assert_eq!(player.get("secondary-sub-text").as_deref(), Some("Nord"));
    check(4.5, [false; 4]);
    check(7.5, [true, true, false, false]);
    assert!(player.get("sub-text").unwrap().contains("Host\nReprise"));
    player.run(&["set", "sid", &side]);
    check(1.5, [false, true, true, false]);
    check(6.5, [false, true, false, true]);
    player.run(&["set", "secondary-sid", "no"]);
    check(6.5, [false, false, false, true]);
    player.run(&["set", "sid", &en]);
    player.run(&["set", "secondary-sid", &side]);
    check(1.5, [true, false, true, false]);
    check(4.5, [false; 4]);
    assert_eq!(player.get("pause").as_deref(), Some("yes"));
}

type Frame = Vec<[u8; 3]>;

fn frame(surface: &Surface) -> Frame {
    surface
        .connection
        .get_image(ImageFormat::Z_PIXMAP, surface.id, 0, 0, 320, 180, u32::MAX)
        .unwrap()
        .reply()
        .unwrap()
        .data
        .chunks_exact(4)
        .map(|pixel| [pixel[0], pixel[1], pixel[2]])
        .collect()
}

fn ink(pixel: &[u8; 3]) -> bool {
    pixel[0].max(pixel[2]) > 120 && pixel[1] < 110
}

fn white(pixel: &[u8; 3]) -> bool {
    pixel.iter().all(|v| *v > 190)
}

fn top(image: &Frame, test: fn(&[u8; 3]) -> bool) -> Option<i32> {
    image.iter().position(test).map(|p| (p / 320) as i32)
}

fn isolated(surface: &Surface, player: &Player, key: &str, id: &str) -> Frame {
    player.run(&["set", "secondary-sid", "no"]);
    player.run(&["set", "sid", "no"]);
    until("missing clear before single-plane capture", || {
        let pixels = frame(surface);
        surface.matches(160, 90, [0, 255, 0]) && !pixels.iter().any(|p| ink(p) || white(p))
    });
    player.run(&["set", key, id]);
    player.run(&["seek", "2", "absolute+exact"]);
    let mut pixels = Frame::new();
    until("single subtitle did not cover the center", || {
        pixels = frame(surface);
        let sample = &pixels[90 * 320 + 160];
        if key == "sid" {
            ink(sample) && !pixels.iter().any(white)
        } else {
            white(sample) && !pixels.iter().any(ink)
        }
    });
    pixels
}

// Reconstruct the expected dual image from the two isolated frames. Compare
// all BGR channels including antialiased edges, accounting for GPU dithering.
// These controls have a flat green background and no other OSD objects.
fn inverse_translation(a: &Frame, b: &Frame, actual: &Frame) -> Option<[i32; 2]> {
    let shifts = [
        top(actual, ink)? - top(a, ink)?,
        top(actual, white)? - top(b, white)?,
    ];
    let background = [0, 255, 0];
    let covered = |p: [u8; 3]| p[0].max(p[2]) > 10 || p[1] < 245;
    for (i, observed) in actual.iter().enumerate() {
        let mut expected = background;
        for (src, dy) in [a, b].into_iter().zip(shifts) {
            let from = (i as i32 - 320 * dy) as usize;
            if let Some(pixel) = src.get(from).copied().filter(|p| covered(*p)) {
                if covered(expected) {
                    return None;
                }
                expected = pixel;
            }
        }
        if observed
            .iter()
            .zip(expected)
            .any(|(x, y)| x.abs_diff(y) > 10)
        {
            return None;
        }
    }
    Some(shifts)
}

fn collisions(surface: &Surface, player: &Player, dir: &Path) {
    player.run(&["set", "secondary-sub-ass-override", "no"]);
    player.run(&["set", "secondary-sid", "no"]);
    player.run(&["set", "sid", "no"]);
    let movie = dir.join("collision.mkv");
    player.run(&[
        "loadfile",
        movie.to_str().unwrap(),
        "replace",
        "-1",
        "start=2",
    ]);
    until("missing dual-plane fixture", || {
        player.get("path").as_deref() == movie.to_str()
            && player.get("track-list/count").as_deref() == Some("8")
            && surface.matches(160, 90, [0, 255, 0])
    });
    let collision = |value| player.get("sub-layout-collision").as_deref() == Some(value);
    for (name, primary, secondary) in [
        ("ASS + ASS", "1", "2"),
        ("ASS + PGS", "1", "3"),
        ("PGS + PGS", "4", "3"),
        ("PGS + VobSub", "4", "5"),
    ] {
        let a = isolated(surface, player, "sid", primary);
        let b = isolated(surface, player, "secondary-sid", secondary);
        let overlap = a.iter().zip(&b).filter(|(p, q)| ink(p) && white(q)).count();
        assert!(
            overlap > 250,
            "{name} did not overlap at the authored position"
        );
        player.run(&["set", "sub-layout", "original"]);
        player.run(&["set", "sid", primary]);
        player.run(&["seek", "2", "absolute+exact"]);
        until(&format!("{name} did not report original overlap"), || {
            collision("yes")
        });
        player.run(&["set", "sub-layout", "auto"]);
        let mut moved = None;
        until(&format!("{name} lost pixels or still overlaps"), || {
            moved = inverse_translation(&a, &b, &frame(surface));
            collision("no") && moved.is_some_and(|[first, second]| first == 0 && second < 0)
        });
        let image = frame(surface);
        let rows = player.rows();
        for color in [ink as fn(&[u8; 3]) -> bool, white] {
            let y = top(&image, color).unwrap() + 4;
            assert_ne!(rows & (1 << (y / 6)), 0, "missing {name} row at {y}");
        }
        assert_eq!(rows & ((1 << 29) | 1), 0);
        println!("{name} original overlap={overlap}, restored BGR translations={moved:?}");
        player.run(&["set", "sub-layout-secondary-lock", "yes"]);
        until(&format!("{name} ignored a locked secondary"), || {
            inverse_translation(&a, &b, &frame(surface))
                .is_some_and(|[first, second]| first > 0 && second == 0)
        });
        player.run(&["set", "sub-layout-secondary-lock", "no"]);
        until("unlock did not restore both redraw regions", || {
            inverse_translation(&a, &b, &frame(surface)) == moved
        });
        if name == "PGS + PGS" {
            player.run(&["set", "sub-layout", "split"]);
            until("split mode did not use both ends of the viewport", || {
                inverse_translation(&a, &b, &frame(surface))
                    .is_some_and(|[first, second]| first > 50 && second < -50)
            });
            player.run(&["set", "sub-layout", "bar"]);
            until(
                "bar did not preserve a separate video and subtitle area",
                || {
                    let pixels = frame(surface);
                    surface.matches(160, 60, [0, 255, 0])
                        && surface.matches(10, 60, [0; 3])
                        && surface.matches(10, 165, [0; 3])
                        && top(&pixels, ink).is_some_and(|y| y >= 155)
                        && top(&pixels, white).is_some_and(|y| (135..155).contains(&y))
                },
            );
            player.run(&["set", "sub-layout", "auto"]);
            player.run(&["seek", "7", "absolute+exact"]);
            until("PGS display clear left stale pixels", || {
                !frame(surface).iter().any(|p| ink(p) || white(p))
                    && surface.matches(10, 165, [0, 255, 0])
                    && player.rows() == 0
            });
            for at in [10, 5, 14, 2] {
                player.run(&["seek", &at.to_string(), "absolute+exact"]);
                until("PGS relocation changed after seek", || {
                    player
                        .get("time-pos")
                        .and_then(|value| value.parse::<f64>().ok())
                        .is_some_and(|time| (time - f64::from(at)).abs() < 0.15)
                        && inverse_translation(&a, &b, &frame(surface)) == moved
                });
            }
        }
    }
    player.run(&["set", "secondary-sid", "6"]);
    player.run(&["seek", "2", "absolute+exact"]);
    until(
        "transparent interior was treated as a filled graphic",
        || {
            let image = frame(surface);
            collision("no")
                && player.rows() == (1 << 30) - 1
                && white(&image[320 + 160])
                && white(&image[178 * 320 + 160])
                && ink(&image[90 * 320 + 160])
        },
    );
    player.run(&["set", "secondary-sid", "7"]);
    player.run(&["seek", "2", "absolute+exact"]);
    until(
        "an opaque full-screen drawing was reported as separable",
        || collision("yes"),
    );
    player.run(&["set", "secondary-sid", "no"]);
    until(
        "detaching the second decoder retained its collision",
        || collision("no") && player.rows() == 0 && ink(&frame(surface)[90 * 320 + 160]),
    );
    assert_eq!(player.get("pause").as_deref(), Some("yes"));
}

// Consume mpv's existing perf-info counters, including the cost of the
// unmodified single-track renderer. A paused frame-step keeps movement and
// media time deterministic even on a software GPU.
fn performance(surface: &Surface, player: &Player) {
    let time = || player.get("time-pos").and_then(|s| s.parse::<f64>().ok());
    let stats = || {
        let data = player.get("perf-info").expect("mpv perf-info unavailable");
        let entries: Vec<serde_json::Value> = serde_json::from_str(&data).unwrap();
        entries
            .into_iter()
            .filter_map(|item| Some((item["name"].as_str()?.to_owned(), item["value"].as_f64()?)))
            .collect::<std::collections::BTreeMap<_, _>>()
    };
    player.run(&["set", "secondary-sid", "no"]);
    player.run(&["set", "sid", "4"]);
    for (mode, secondary) in [("single", "no"), ("disjoint", "6"), ("overlap", "3")] {
        player.run(&["set", "secondary-sid", secondary]);
        let _ = stats();
        player.run(&["seek", "2", "absolute+exact"]);
        until("metrics fixture did not settle", || {
            let pixels = frame(surface);
            time().is_some_and(|t| (2.0 - t).abs() < 0.1)
                && ink(&pixels[90 * 320 + 160])
                && match mode {
                    "single" => !pixels.iter().any(white),
                    "disjoint" => white(&pixels[320 + 160]),
                    _ => white(&pixels[70 * 320 + 160]),
                }
        });
        let mut frames = 0.0;
        let mut solves = 0.0;
        let mut masks = 0.0;
        let mut sampled = 0.0;
        let mut moved = 0.0;
        let mut decode_ms = 0.0;
        let mut sample_ms = 0.0;
        let mut solve_ms = 0.0;
        for _ in 0..6 {
            let before = time().unwrap();
            player.run(&["frame-step"]);
            until("subtitle frame-step did not finish", || {
                time().is_some_and(|t| t > before + 0.03)
                    && player.get("pause").as_deref() == Some("yes")
            });
            let data = stats();
            let field = |key| data.get(key).copied().unwrap_or_default();
            frames += field("osd/subtitle-frames");
            solves += field("osd/layout-solves");
            masks += field("osd/layout-masks");
            sampled = field("osd/layout-source-pixels");
            moved = field("osd/layout-descriptor-bytes");
            decode_ms += field("osd/sub-render/time");
            sample_ms += field("osd/layout-sampling/time");
            solve_ms += field("osd/layout-placement/time");
        }
        println!(
            "Layout {mode} frames={frames} solves={solves} masks={masks} sampled_pixels={sampled} moved_descriptor_bytes={moved} decode_ms={decode_ms} sample_ms={sample_ms} solve_ms={solve_ms}"
        );
        assert!(frames >= 3.0 && solves < frames && masks < frames * 2.0);
        assert_eq!(sampled > 0.0, mode != "single");
        assert_eq!(moved > 0.0, mode == "overlap");
    }
}
