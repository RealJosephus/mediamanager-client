use super::{Tab, WebviewWindow, error};

// Only undo a transition performed by this viewport. AppKit/WebKit creates and
// dismisses a separate fullscreen window, including when the host is already in a Space.
pub(super) struct WindowLease(Option<WebviewWindow>);

impl WindowLease {
    #[cfg(target_os = "linux")]
    pub(super) fn abandon(mut self) {
        // A destroyed window cannot be restored to its previous size.
        self.0 = None;
    }

    pub fn enter(window: &WebviewWindow) -> Result<Self, String> {
        if cfg!(target_os = "macos") || window.is_fullscreen().map_err(error)? {
            return Ok(Self(None));
        }
        window.set_fullscreen(true).map_err(error)?;
        Ok(Self(Some(window.clone())))
    }
}

impl Drop for WindowLease {
    fn drop(&mut self) {
        if let Some(window) = self.0.take() {
            let _ = window.set_fullscreen(false);
        }
    }
}

#[cfg(not(target_os = "macos"))]
pub(super) fn changed(window: &WebviewWindow) {
    let _ = window.eval("window.dispatchEvent(new Event('host-web-display'))");
}

impl Tab {
    pub(super) fn fullscreen(&self) -> Option<bool> {
        if self.events.borrow().crashed {
            return Some(false);
        }
        #[cfg(target_os = "linux")]
        {
            Some(self.events.borrow().fullscreen)
        }
        #[cfg(windows)]
        {
            use windows::core::BOOL;
            use wry::WebViewExtWindows;
            let mut active = BOOL::default();
            unsafe {
                self.view
                    .controller()
                    .CoreWebView2()
                    .ok()?
                    .ContainsFullScreenElement(&mut active)
                    .ok()?;
            }
            Some(active.as_bool())
        }
        #[cfg(target_os = "macos")]
        {
            use wry::WebViewExtMacOS;
            unsafe extern "C" {
                fn mm_page_fullscreen(view: *const std::ffi::c_void) -> i32;
            }
            let web = self.view.webview();
            match unsafe { mm_page_fullscreen(std::ptr::from_ref(&*web).cast()) } {
                0 => Some(false),
                1 => Some(true),
                _ => None,
            }
        }
    }

    pub(super) fn exit_fullscreen(&self) -> Result<(), String> {
        if self.events.borrow().crashed {
            return Ok(());
        }
        self.view.evaluate_script(
            "(()=>{if(document.fullscreenElement||document.webkitFullscreenElement)(document.exitFullscreen||document.webkitExitFullscreen)?.call(document)})()"
        ).map_err(error)
    }
}
