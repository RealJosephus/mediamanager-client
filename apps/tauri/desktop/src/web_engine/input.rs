//! WebKitGTK clears transient activation at the end of script evaluation.
//! A background poll between a trusted press and its click would prevent the
//! page from entering fullscreen or opening a permitted popup. Queue only the
//! host's exchanges, leaving native input and page scripts untouched.
use super::{WebView, data, evaluate_exchange};
use gtk::{
    gdk::{Event, EventType as Kind},
    glib,
    prelude::WidgetExt,
};
use std::cell::RefCell;
use std::collections::HashSet;
use std::rc::{Rc, Weak};
use std::time::{Duration, Instant};
use webkit2gtk::{LoadEvent, WebViewExt};
use wry::WebViewExtUnix;

const MAX_PENDING: usize = 32;
// Bound a lost release (for example after a system drag) by WebKit's
// transient activation lifetime. The usual path ends at release.
const LIFETIME: Duration = Duration::from_secs(5);
const DISPATCH: Duration = Duration::from_millis(64);

#[derive(Debug, Hash, Eq, PartialEq)]
enum Press {
    Button(u32),
    Key(u32),
    Touch(gtk::gdk::EventSequence),
}

#[derive(Default)]
struct Gesture {
    held: HashSet<Press>,
    deadline: Option<Instant>,
}

impl Gesture {
    fn input(&mut self, press: Press, down: bool, at: Instant) {
        if self.deadline.is_some_and(|until| at >= until) {
            self.held.clear();
        }
        let touch = matches!(press, Press::Touch(_));
        if down {
            self.held.insert(press);
            self.deadline = Some(at + LIFETIME);
        } else {
            self.held.remove(&press);
            if self.held.is_empty() {
                // Let WebKit dispatch the release and the resulting click.
                // A touchscreen tap can also synthesize mouse events.
                self.deadline = Some(
                    at + if touch {
                        Duration::from_millis(350)
                    } else {
                        DISPATCH
                    },
                );
            }
        }
    }

    fn observe(&mut self, event: &Event) -> bool {
        let kind = event.event_type();
        let change = match kind {
            Kind::ButtonPress | Kind::ButtonRelease => event
                .button()
                .map(|b| (Press::Button(b), kind == Kind::ButtonPress)),
            Kind::KeyPress | Kind::KeyRelease => event
                .keyval()
                .map(|k| (Press::Key(k), kind == Kind::KeyPress)),
            Kind::TouchBegin | Kind::TouchEnd | Kind::TouchCancel => event
                .event_sequence()
                .map(|s| (Press::Touch(s), kind == Kind::TouchBegin)),
            _ => None,
        };
        let Some((press, down)) = change else {
            return false;
        };
        self.input(press, down, Instant::now());
        true
    }

    fn delay(&self, at: Instant) -> Option<Duration> {
        self.deadline.filter(|end| *end > at).map(|end| end - at)
    }
}

#[derive(Default)]
struct State {
    gesture: Gesture,
    pending: Vec<(String, data::Sender)>,
    timer: Option<glib::SourceId>,
}

pub(super) struct Exchanges {
    view: Weak<WebView>,
    state: RefCell<State>,
}

impl Exchanges {
    pub(super) fn attach(view: &Rc<WebView>) -> Rc<Self> {
        let queue = Rc::new(Self {
            view: Rc::downgrade(view),
            state: RefCell::default(),
        });
        let input = Rc::downgrade(&queue);
        let web = view.webview();
        web.connect_event(move |_, event| {
            if let Some(queue) = input.upgrade() {
                let changed = queue.state.borrow_mut().gesture.observe(event);
                if changed {
                    queue.schedule();
                }
            }
            glib::Propagation::Proceed
        });
        let navigation = Rc::downgrade(&queue);
        web.connect_load_changed(move |_, phase| {
            if phase == LoadEvent::Started
                && let Some(queue) = navigation.upgrade()
            {
                queue.cancel();
            }
        });
        queue
    }

    pub(super) fn submit(self: &Rc<Self>, text: String, tx: data::Sender) -> Result<(), String> {
        let mut state = self.state.borrow_mut();
        if state.pending.is_empty() && state.gesture.delay(Instant::now()).is_none() {
            drop(state);
            let view = self.view.upgrade().ok_or("Closed viewport")?;
            return evaluate_exchange(&view, &text, tx);
        }
        if state.pending.len() >= MAX_PENDING {
            return Err("Web stage is busy".into());
        }
        state.pending.push((text, tx));
        let arm = state.timer.is_none();
        drop(state);
        if arm {
            self.schedule();
        }
        Ok(())
    }

    fn schedule(self: &Rc<Self>) {
        let mut state = self.state.borrow_mut();
        if state.pending.is_empty() {
            return;
        }
        if let Some(source) = state.timer.take() {
            source.remove();
        }
        let delay = state.gesture.delay(Instant::now()).unwrap_or_default();
        let queue = Rc::downgrade(self);
        state.timer = Some(glib::timeout_add_local_once(
            delay.max(Duration::from_millis(1)),
            move || {
                if let Some(queue) = queue.upgrade() {
                    queue.flush();
                }
            },
        ));
    }

    fn flush(self: &Rc<Self>) {
        let mut state = self.state.borrow_mut();
        state.timer = None;
        if state.gesture.delay(Instant::now()).is_some() {
            drop(state);
            self.schedule();
            return;
        }
        let pending = std::mem::take(&mut state.pending);
        drop(state);
        let Some(view) = self.view.upgrade() else {
            return;
        };
        for (text, tx) in pending {
            if tx.is_closed() {
                continue;
            }
            if let Err(message) = evaluate_exchange(&view, &text, tx.clone()) {
                let _ = tx.try_send(Err(message));
            }
        }
    }

    fn cancel(&self) {
        let state = self.state.take();
        if let Some(source) = state.timer {
            source.remove();
        }
        for (_, tx) in state.pending {
            let _ = tx.try_send(Err("Document changed".into()));
        }
    }
}

impl Drop for Exchanges {
    fn drop(&mut self) {
        self.cancel();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pressing_and_releasing_multiple_inputs_protects_the_entire_click() {
        let start = Instant::now();
        let mut gesture = Gesture::default();
        assert_eq!(gesture.delay(start), None);
        gesture.input(Press::Button(1), true, start);
        gesture.input(Press::Key(32), true, start);
        gesture.input(Press::Key(32), false, start);
        assert!(gesture.delay(start + DISPATCH).is_some());
        let release = start + Duration::from_millis(150);
        gesture.input(Press::Button(1), false, release);
        assert_eq!(gesture.delay(release), Some(DISPATCH));
        assert_eq!(gesture.delay(release + DISPATCH), None);
    }

    #[test]
    fn a_lost_release_cannot_block_a_later_gesture() {
        let start = Instant::now();
        let mut gesture = Gesture::default();
        gesture.input(Press::Button(1), true, start);
        let next = start + LIFETIME;
        assert_eq!(gesture.delay(next), None);
        gesture.input(Press::Button(3), true, next);
        gesture.input(Press::Button(3), false, next);
        assert_eq!(gesture.delay(next), Some(DISPATCH));
    }
}
