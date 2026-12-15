//! Only navigation failures can ask for an exception. The pending native
//! certificate or deferral stays attached to this tab, never to the worker.
use super::{Url, Value, WebView, json, permitted_url};
use std::cell::{Cell, RefCell};
use std::rc::Rc;

struct Pending {
    id: String,
    host: String,
    reason: &'static str,
    finish: Option<Box<dyn FnOnce(bool)>>,
}

impl Drop for Pending {
    fn drop(&mut self) {
        if let Some(finish) = self.finish.take() {
            finish(false);
        }
    }
}

#[derive(Default)]
pub(super) struct Gate {
    serial: Cell<u64>,
    destination: RefCell<Option<Url>>,
    pending: RefCell<Option<Pending>>,
}

fn destination(url: &str) -> Option<Url> {
    let mut address = Url::parse(&permitted_url(url)?).ok()?;
    address.set_fragment(None);
    (address.scheme() == "https").then_some(address)
}

impl Gate {
    pub(super) fn navigate(&self, url: &str) {
        self.cancel();
        self.destination.replace(destination(url));
    }

    pub(super) fn cancel(&self) {
        let old = self.pending.take();
        drop(old);
    }

    fn ask(&self, address: &Url, reason: &'static str, finish: impl FnOnce(bool) + 'static) {
        if self.destination.borrow().as_ref() != Some(address) || self.pending.borrow().is_some() {
            finish(false);
            return;
        }
        let serial = self.serial.get().wrapping_add(1);
        self.serial.set(serial);
        self.pending.replace(Some(Pending {
            id: serial.to_string(),
            host: address
                .origin()
                .ascii_serialization()
                .trim_start_matches("https://")
                .to_owned(),
            reason,
            finish: Some(Box::new(finish)),
        }));
    }

    pub(super) fn snapshot(&self) -> Option<Value> {
        self.pending.borrow().as_ref().map(|request| {
            json!({
                "id": request.id, "host": request.host, "reason": request.reason,
            })
        })
    }

    pub(super) fn answer(&self, id: &str, allow: bool) -> Result<(), String> {
        if self
            .pending
            .borrow()
            .as_ref()
            .is_none_or(|request| request.id != id)
        {
            return Err("Certificate request expired".into());
        }
        let mut request = self.pending.take().unwrap();
        if let Some(finish) = request.finish.take() {
            finish(allow);
        }
        Ok(())
    }
}

#[cfg(windows)]
pub(super) fn attach(view: &WebView, gate: &Rc<Gate>) -> Result<(), String> {
    use webview2_com::{
        Microsoft::Web::WebView2::Win32::*, ServerCertificateErrorDetectedEventHandler, take_pwstr,
    };
    use windows::core::{Interface, PWSTR};
    use wry::WebViewExtWindows;
    let weak = Rc::downgrade(gate);
    unsafe {
        let core = view.controller().CoreWebView2().map_err(super::error)?;
        let Ok(core) = core.cast::<ICoreWebView2_14>() else {
            // Older runtimes retain their built-in TLS warning.
            return Ok(());
        };
        core.add_ServerCertificateErrorDetected(
            &ServerCertificateErrorDetectedEventHandler::create(Box::new(move |_, args| {
                let Some(args) = args else { return Ok(()) };
                args.SetAction(COREWEBVIEW2_SERVER_CERTIFICATE_ERROR_ACTION_CANCEL)?;
                let Some(gate) = weak.upgrade() else {
                    return Ok(());
                };
                let mut uri = PWSTR::null();
                args.RequestUri(&mut uri)?;
                let Some(url) = destination(&take_pwstr(uri)) else {
                    return Ok(());
                };
                if gate.destination.borrow().as_ref() != Some(&url) {
                    return Ok(());
                }
                let mut status = COREWEBVIEW2_WEB_ERROR_STATUS::default();
                args.ErrorStatus(&mut status)?;
                let reason = match status {
                    COREWEBVIEW2_WEB_ERROR_STATUS_CERTIFICATE_EXPIRED => "expired",
                    COREWEBVIEW2_WEB_ERROR_STATUS_CERTIFICATE_COMMON_NAME_IS_INCORRECT => {
                        "mismatch"
                    }
                    COREWEBVIEW2_WEB_ERROR_STATUS_CERTIFICATE_REVOKED => "revoked",
                    _ => "invalid",
                };
                let deferred = args.GetDeferral()?;
                gate.ask(&url, reason, move |allow| {
                    if allow {
                        let _ = args
                            .SetAction(COREWEBVIEW2_SERVER_CERTIFICATE_ERROR_ACTION_ALWAYS_ALLOW);
                    }
                    let _ = deferred.Complete();
                });
                Ok(())
            })),
            &mut 0,
        )
        .map_err(super::error)
    }
}

#[cfg(target_os = "linux")]
pub(super) fn attach(view: &WebView, gate: &Rc<Gate>) -> Result<(), String> {
    use gtk::{gio::TlsCertificateFlags as Flags, prelude::ObjectExt};
    use webkit2gtk::{WebContextExt, WebViewExt};
    use wry::WebViewExtUnix;
    let weak = Rc::downgrade(gate);
    view.webview()
        .connect_load_failed_with_tls_errors(move |view, url, certificate, errors| {
            let (Some(gate), Some(address)) = (weak.upgrade(), destination(url)) else {
                return false;
            };
            if gate.destination.borrow().as_ref() != Some(&address) {
                return false;
            }
            let reason = if errors.contains(Flags::REVOKED) {
                "revoked"
            } else if errors.contains(Flags::BAD_IDENTITY) {
                "mismatch"
            } else if errors.contains(Flags::EXPIRED) {
                "expired"
            } else if errors.contains(Flags::NOT_ACTIVATED) {
                "early"
            } else {
                "invalid"
            };
            let cert = certificate.clone();
            let host = address.host_str().unwrap_or_default().to_owned();
            let target = url.to_owned();
            let page = view.downgrade();
            gate.ask(&address, reason, move |allow| {
                if allow
                    && let Some(view) = page.upgrade()
                    && let Some(context) = view.context()
                {
                    context.allow_tls_certificate_for_host(&cert, &host);
                    view.load_uri(&target);
                }
            });
            true
        });
    Ok(())
}

#[cfg(target_os = "macos")]
pub(super) fn attach(view: &WebView, gate: &Rc<Gate>) -> Result<(), String> {
    use std::{
        ffi::{CStr, c_char, c_void},
        rc::Weak,
    };
    use wry::WebViewExtMacOS;
    unsafe extern "C" {
        fn mm_install_trust(
            view: *const c_void,
            context: *const c_void,
            ask: extern "C" fn(*const c_void, *const c_char, i32, i32, *mut c_void),
            release: extern "C" fn(*const c_void),
        );
        fn mm_finish_trust(block: *mut c_void, allow: bool);
    }
    extern "C" fn release(context: *const c_void) {
        unsafe {
            drop(Weak::<Gate>::from_raw(context.cast()));
        }
    }
    extern "C" fn ask(
        context: *const c_void,
        host: *const c_char,
        port: i32,
        code: i32,
        reply: *mut c_void,
    ) {
        let weak = std::mem::ManuallyDrop::new(unsafe { Weak::<Gate>::from_raw(context.cast()) });
        if let Some(gate) = weak.upgrade()
            && !host.is_null()
        {
            let target = gate.destination.borrow().clone();
            if let Some(url) = target
                && url.host_str() == unsafe { CStr::from_ptr(host) }.to_str().ok()
                && i32::from(url.port_or_known_default().unwrap_or_default()) == port
            {
                let reason = match code {
                    1 => "expired",
                    2 => "early",
                    3 => "mismatch",
                    4 => "revoked",
                    _ => "invalid",
                };
                gate.ask(&url, reason, move |allow| unsafe {
                    mm_finish_trust(reply, allow)
                });
                return;
            }
        }
        unsafe {
            mm_finish_trust(reply, false);
        }
    }
    let web = view.webview();
    unsafe {
        mm_install_trust(
            std::ptr::from_ref(&*web).cast(),
            Weak::into_raw(Rc::downgrade(gate)).cast(),
            ask,
            release,
        );
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn only_a_current_top_level_challenge_can_be_approved() {
        let gate = Gate::default();
        gate.navigate("https://movie.example/watch#chapter");
        let target = destination("https://movie.example/watch").unwrap();
        gate.ask(
            &destination("https://cdn.example/ad").unwrap(),
            "invalid",
            |allow| assert!(!allow),
        );
        assert!(gate.snapshot().is_none());
        gate.ask(&target, "expired", |allow| assert!(!allow));
        gate.navigate(target.as_str());
        gate.ask(&target, "invalid", |allow| assert!(allow));
        assert!(gate.answer("1", true).is_err());
        assert_eq!(gate.snapshot().unwrap()["host"], "movie.example");
        gate.answer("2", true).unwrap();
        assert!(gate.answer("2", true).is_err());
        gate.ask(&target, "invalid", |allow| assert!(!allow));
    }
}
