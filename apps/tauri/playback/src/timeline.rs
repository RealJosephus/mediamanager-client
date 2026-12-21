use super::NativePlayer;
use libmpv2_sys as mpv;
use serde::Deserialize;
use std::ffi::{CStr, CString};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, Instant};

static NEXT_COMMAND: AtomicU64 = AtomicU64::new(1);

#[derive(Deserialize, PartialEq, Eq, Clone, Copy)]
#[serde(rename_all = "lowercase")]
enum Action {
    Cache,
    Probe,
    Cancel,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Request {
    id: u64,
    seconds: f64,
    action: Action,
}

struct Hover {
    id: u64,
    seconds: f64,
    started: Instant,
    action: Action,
    reply: Option<String>,
}

#[derive(Default)]
pub(super) struct Previews {
    hover: Option<Hover>,
    running: Option<u64>,
    cancelling: bool,
    last_probe: Option<Instant>,
    tripped: bool,
}

impl<S> NativePlayer<S> {
    fn abort_preview(&self, state: &mut Previews) {
        if let Some(command) = state.running
            && !state.cancelling
        {
            state.cancelling = true;
            unsafe { mpv::mpv_abort_async_command(self.core.as_ptr(), command) };
        }
    }

    pub(super) fn reset_previews(&self) {
        let mut state = self.previews.borrow_mut();
        self.abort_preview(&mut state);
        *state = Previews::default();
    }

    // Consume a reply before the next mpv_wait_event invalidates its storage.
    pub(super) fn read_preview(&self, event: &mpv::mpv_event) {
        let mut state = self.previews.borrow_mut();
        if state.running != Some(event.reply_userdata) {
            return;
        }
        state.running = None;
        if std::mem::take(&mut state.cancelling) {
            return;
        }
        let reply = if event.error >= 0 && !event.data.is_null() {
            let result = unsafe { &(*event.data.cast::<mpv::mpv_event_command>()).result };
            if result.format == mpv::mpv_format_MPV_FORMAT_STRING
                && !unsafe { result.u.string }.is_null()
            {
                unsafe { CStr::from_ptr(result.u.string) }
                    .to_str()
                    .unwrap_or("empty")
            } else {
                "empty"
            }
        } else {
            "empty"
        };
        let value = match reply {
            "failed" => {
                state.tripped = true;
                "empty"
            }
            "probe" if !state.tripped => "probe",
            image if image.starts_with("data:image/png;base64,") && image.len() <= 90_000 => image,
            _ => "empty",
        };
        if let Some(hover) = state.hover.as_mut() {
            hover.reply = Some(value.to_owned());
        }
    }

    /// The bridge can supply only a timestamp, request sequence and operation.
    /// Calling again polls the same command without blocking the host surface.
    pub fn timeline_preview(&self, revision: u64, input: &str) -> Result<String, String> {
        self.drain_events();
        if revision == 0 || revision != self.track_revision.get() || self.music_mode.get() {
            return Ok("empty".into());
        }
        if input.len() > 256 {
            return Err("Invalid preview request".into());
        }
        let req: Request = serde_json::from_str(input).map_err(|_| "Invalid preview request")?;
        if req.id == 0 || !(0.0..=9_007_199_254.0).contains(&req.seconds) {
            return Err("Invalid preview position".into());
        }
        let now = Instant::now();
        let mut state = self.previews.borrow_mut();
        let previous = state.hover.as_ref().map_or(0, |h| h.id);
        if req.id < previous || (req.id > previous && req.action == Action::Probe) {
            return Ok("empty".into());
        }
        if req.id > previous {
            self.abort_preview(&mut state);
            state.hover = Some(Hover {
                id: req.id,
                seconds: req.seconds,
                started: now,
                action: req.action,
                reply: None,
            });
        }
        if req.action == Action::Cancel {
            self.abort_preview(&mut state);
            state.hover.as_mut().unwrap().action = Action::Cancel;
            return Ok("empty".into());
        }
        let hover = state.hover.as_ref().unwrap();
        if hover.action == Action::Cancel || hover.seconds != req.seconds {
            return Ok("empty".into());
        }
        if req.action == hover.action {
            if let Some(value) = &hover.reply {
                return Ok(value.clone());
            }
        } else {
            if req.action != Action::Probe
                || hover.reply.as_deref() != Some("probe")
                || state.tripped
            {
                return Ok("empty".into());
            }
            if now.duration_since(hover.started) < Duration::from_millis(220)
                || state
                    .last_probe
                    .is_some_and(|last| now.duration_since(last) < Duration::from_millis(500))
            {
                return Ok("pending".into());
            }
            state.last_probe = Some(now);
            let hover = state.hover.as_mut().unwrap();
            hover.action = Action::Probe;
            hover.reply = None;
        }
        // A cancelled read must have left the worker before a new one starts.
        if state.running.is_some() {
            return Ok("pending".into());
        }
        let command = NEXT_COMMAND.fetch_add(1, Ordering::Relaxed);
        let entry = CString::new(self.playlist_entry.get().to_string()).unwrap();
        let seconds = CString::new(req.seconds.to_string()).unwrap();
        let probe = if req.action == Action::Probe {
            c"yes"
        } else {
            c"no"
        };
        let mut args = [
            c"timeline-preview".as_ptr(),
            entry.as_ptr(),
            seconds.as_ptr(),
            probe.as_ptr(),
            std::ptr::null(),
        ];
        if unsafe { mpv::mpv_command_async(self.core.as_ptr(), command, args.as_mut_ptr()) } < 0 {
            return Ok("empty".into());
        }
        state.running = Some(command);
        Ok("pending".into())
    }
}
