//! Only unprivileged hit-test data travels from the child to the active plugin.
use super::{Events, Rc, RefCell, Value, WebView, json, permitted_url};

fn target(link: Option<&str>, media: Option<&str>) -> Value {
    json!({ "link": link.and_then(permitted_url), "media": media.and_then(permitted_url) })
}

#[cfg(target_os = "linux")]
pub(super) fn attach(view: &WebView, events: &Rc<RefCell<Events>>) -> Result<(), String> {
    use webkit2gtk::{HitTestResultExt, WebViewExt};
    use wry::WebViewExtUnix;
    let events = events.clone();
    view.webview().connect_context_menu(move |_, _, _, hit| {
        if hit.context_is_editable() || hit.context_is_selection() {
            return false;
        }
        let media = hit.image_uri().or_else(|| hit.media_uri());
        events.borrow_mut().context_menu =
            Some(target(hit.link_uri().as_deref(), media.as_deref()));
        true
    });
    Ok(())
}

#[cfg(windows)]
pub(super) fn attach(view: &WebView, events: &Rc<RefCell<Events>>) -> Result<(), String> {
    use webview2_com::{
        ContextMenuRequestedEventHandler, Microsoft::Web::WebView2::Win32::ICoreWebView2_11,
        take_pwstr,
    };
    use windows::core::{BOOL, Interface, PWSTR};
    use wry::WebViewExtWindows;
    let events = events.clone();
    unsafe {
        let web = view
            .controller()
            .CoreWebView2()
            .map_err(super::error)?
            .cast::<ICoreWebView2_11>()
            .map_err(super::error)?;
        web.add_ContextMenuRequested(
            &ContextMenuRequestedEventHandler::create(Box::new(move |_, args| {
                let Some(args) = args else { return Ok(()) };
                let hit = args.ContextMenuTarget()?;
                let mut flag = BOOL::default();
                hit.IsEditable(&mut flag)?;
                if flag.as_bool() {
                    return Ok(());
                }
                hit.HasSelection(&mut flag)?;
                if flag.as_bool() {
                    return Ok(());
                }
                hit.HasLinkUri(&mut flag)?;
                let link = if flag.as_bool() {
                    let mut uri = PWSTR::null();
                    hit.LinkUri(&mut uri)?;
                    Some(take_pwstr(uri))
                } else {
                    None
                };
                hit.HasSourceUri(&mut flag)?;
                let media = if flag.as_bool() {
                    let mut uri = PWSTR::null();
                    hit.SourceUri(&mut uri)?;
                    Some(take_pwstr(uri))
                } else {
                    None
                };
                events.borrow_mut().context_menu = Some(target(link.as_deref(), media.as_deref()));
                args.SetHandled(true)
            })),
            &mut 0,
        )
        .map_err(super::error)
    }
}

#[cfg(target_os = "macos")]
pub(super) fn attach(view: &WebView, _: &Rc<RefCell<Events>>) -> Result<(), String> {
    use wry::WebViewExtMacOS;
    unsafe extern "C" {
        fn mm_install_page_menu(view: *const std::ffi::c_void);
    }
    let web = view.webview();
    unsafe {
        mm_install_page_menu(std::ptr::from_ref(&*web).cast());
    }
    Ok(())
}

#[cfg(target_os = "macos")]
pub(super) fn take(view: &WebView) -> Option<Value> {
    use std::ffi::{CStr, c_char, c_void};
    use wry::WebViewExtMacOS;
    unsafe extern "C" {
        fn mm_take_page_menu(
            view: *const c_void,
            context: *mut c_void,
            read: extern "C" fn(*mut c_void, *const c_char, *const c_char),
        );
    }
    extern "C" fn read(context: *mut c_void, link: *const c_char, media: *const c_char) {
        let value = unsafe {
            target(
                CStr::from_ptr(link).to_str().ok(),
                CStr::from_ptr(media).to_str().ok(),
            )
        };
        unsafe {
            *context.cast::<Option<Value>>() = Some(value);
        }
    }
    let mut result: Option<Value> = None;
    let web = view.webview();
    // Synchronous call, neither the temporary output nor UTF-8 pointers escape.
    unsafe {
        mm_take_page_menu(
            std::ptr::from_ref(&*web).cast(),
            std::ptr::from_mut(&mut result).cast(),
            read,
        );
    }
    result
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn only_external_web_targets_leave_the_hit_test() {
        assert_eq!(
            target(Some("javascript:alert(1)"), Some("file:///private")),
            json!({"link":null,"media":null})
        );
        assert_eq!(
            target(
                Some("https://example.org/"),
                Some("http://tauri.localhost/")
            ),
            json!({"link":"https://example.org/","media":null})
        );
    }
}
