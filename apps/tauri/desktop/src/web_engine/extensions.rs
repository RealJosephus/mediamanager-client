//! The WebKit controller belongs to a plugin profile. A workspace receives
//! opaque package IDs and display metadata, never file paths or native handles.
use super::{WebView, WebviewWindow, data::Sender, error};
use std::ffi::{CStr, CString, c_char, c_void};
use std::ptr::{NonNull, from_ref, null};
use wry::{WebViewExtDarwin, WebViewExtMacOS};

unsafe extern "C" {
    fn mm_extensions_available() -> bool;
    fn mm_extensions_new(uuid: *const u8, proxy: *const c_char) -> *mut c_void;
    fn mm_extensions_release(manager: *mut c_void);
    fn mm_extensions_configure(manager: *mut c_void, config: *const c_void);
    fn mm_extensions_view(manager: *mut c_void, view: *const c_void, change: i32);
    fn mm_extensions_request(
        manager: *mut c_void,
        window: *const c_void,
        view: *const c_void,
        kind: *const c_char,
        id: *const c_char,
        labels: *const c_char,
        token: *mut c_void,
        complete: extern "C" fn(*mut c_void, *const c_char, *const c_char),
    );
    fn mm_extensions_erase(
        uuid: *const u8,
        token: *mut c_void,
        complete: extern "C" fn(*mut c_void, bool),
    );
}

pub(super) fn available() -> bool {
    unsafe { mm_extensions_available() }
}

pub(super) struct Manager(NonNull<c_void>);

impl Drop for Manager {
    fn drop(&mut self) {
        unsafe { mm_extensions_release(self.0.as_ptr()) };
    }
}

impl Manager {
    pub fn new(key: &str) -> Result<Self, String> {
        let uuid = md5::compute(key.as_bytes()).0;
        let proxy = super::apple_web_proxy_endpoint()?;
        let endpoint = proxy.as_ref().map_or(null(), |url| url.as_ptr());
        NonNull::new(unsafe { mm_extensions_new(uuid.as_ptr(), endpoint) })
            .map(Self)
            .ok_or_else(|| "Web extensions unavailable".into())
    }

    pub fn configure(&self, config: &objc2_web_kit::WKWebViewConfiguration) {
        unsafe { mm_extensions_configure(self.0.as_ptr(), from_ref(config).cast()) }
    }

    pub fn view(&self, view: &WebView, change: ViewChange) {
        let web = view.webview();
        unsafe { mm_extensions_view(self.0.as_ptr(), from_ref(&*web).cast(), change as i32) }
    }

    pub fn request(
        &self,
        window: &WebviewWindow,
        view: Option<&WebView>,
        kind: String,
        id: Option<String>,
        labels: std::collections::HashMap<String, String>,
        tx: Sender,
    ) -> Result<(), String> {
        extern "C" fn complete(token: *mut c_void, json: *const c_char, failure: *const c_char) {
            let tx = unsafe { Box::from_raw(token.cast::<Sender>()) };
            let result = if !failure.is_null() {
                Err(unsafe { CStr::from_ptr(failure) }
                    .to_string_lossy()
                    .into_owned())
            } else if json.is_null() {
                Err("Extension request failed".into())
            } else {
                serde_json::from_slice(unsafe { CStr::from_ptr(json) }.to_bytes()).map_err(error)
            };
            let _ = tx.try_send(result);
        }
        let parent = window.ns_window().map_err(error)?;
        let web = view.map(|view| view.webview());
        let kind = CString::new(kind).map_err(error)?;
        let id = CString::new(id.unwrap_or_default()).map_err(error)?;
        let labels = CString::new(serde_json::to_vec(&labels).map_err(error)?).map_err(error)?;
        unsafe {
            mm_extensions_request(
                self.0.as_ptr(),
                parent,
                web.as_deref().map_or(null(), |view| from_ref(view).cast()),
                kind.as_ptr(),
                id.as_ptr(),
                labels.as_ptr(),
                Box::into_raw(Box::new(tx)).cast(),
                complete,
            );
        }
        Ok(())
    }
}

#[repr(i32)]
pub(super) enum ViewChange {
    Attach,
    Activate,
    Detach,
}

pub(super) fn erase(uuid: [u8; 16], tx: Sender) {
    extern "C" fn complete(token: *mut c_void, ok: bool) {
        let (uuid, tx) = *unsafe { Box::from_raw(token.cast::<([u8; 16], Sender)>()) };
        if !ok {
            let _ = tx.try_send(Err("Could not remove extension data".into()));
            return;
        }
        WebView::remove_data_store(&uuid, move |result| {
            let _ = tx.try_send(result.map(|_| serde_json::Value::Null).map_err(error));
        });
    }
    unsafe {
        mm_extensions_erase(
            uuid.as_ptr(),
            Box::into_raw(Box::new((uuid, tx))).cast(),
            complete,
        )
    }
}
