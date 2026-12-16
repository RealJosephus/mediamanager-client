//! Minimize optional application identifiers on isolated browsing surfaces.
//! Keep the installed engine's own version and platform, including after updates.
//! No changes to the player, provider HTTP, TLS, or website credentials.

#[cfg(any(windows, target_os = "linux", test))]
fn product(name: &str) -> bool {
    let name = name.split('/').next().unwrap_or_default();
    [
        "webview",
        "webview2",
        "androidwebview",
        "wkwebview",
        "edgwebview",
        "edgwebview2",
        "tauri",
        "wry",
        "mediamanager",
        "mediamanager-client",
        "dev.mediamanager.client",
    ]
    .iter()
    .any(|token| name.eq_ignore_ascii_case(token))
}

#[cfg(any(windows, target_os = "linux", test))]
fn user_agent(native: &str) -> Option<String> {
    let mut removed = false;
    let clean = native
        .split_ascii_whitespace()
        .filter(|part| {
            if product(part) {
                removed = true;
                return false;
            }
            true
        })
        .collect::<Vec<_>>()
        .join(" ");
    (removed && !clean.is_empty()).then_some(clean)
}

#[cfg(any(windows, target_os = "linux", test))]
fn layout_agent(native: &str, mobile: bool) -> Option<String> {
    let clean = user_agent(native);
    if !mobile {
        return clean;
    }
    let base = clean.as_deref().unwrap_or(native);
    let agent = match base.find('(').zip(base.find(')')) {
        Some((start, end)) if start < end => {
            format!("{}(Linux; Android){}", &base[..start], &base[end + 1..])
        }
        _ => base.to_owned(),
    };
    Some(if agent.contains(" Mobile ") {
        agent
    } else {
        agent.replace(" Safari/", " Mobile Safari/")
    })
}

#[cfg(target_os = "macos")]
pub(super) fn configure(view: &super::WebView, mobile: bool) {
    use wry::WebViewExtMacOS;
    unsafe extern "C" {
        fn mm_prefer_page_layout(view: *const std::ffi::c_void, mobile: bool);
    }
    let web = view.webview();
    unsafe {
        mm_prefer_page_layout(std::ptr::from_ref(&*web).cast(), mobile);
    }
}

#[cfg(target_os = "linux")]
pub(super) fn configure(view: &super::WebView, mobile: bool) {
    use webkit2gtk::{SettingsExt, WebViewExt};
    use wry::WebViewExtUnix;
    if let Some(settings) = view.webview().settings()
        && let Some(native) = settings.user_agent()
        && let Some(clean) = layout_agent(native.as_str(), mobile)
    {
        settings.set_user_agent(Some(&clean));
    }
}

#[cfg(windows)]
pub(super) fn current_agent(view: &super::WebView) -> windows::core::Result<String> {
    use webview2_com::{Microsoft::Web::WebView2::Win32::ICoreWebView2Settings2, take_pwstr};
    use windows::core::{Interface, PWSTR};
    use wry::WebViewExtWindows;
    unsafe {
        let settings = view
            .controller()
            .CoreWebView2()?
            .Settings()?
            .cast::<ICoreWebView2Settings2>()?;
        let mut current = PWSTR::null();
        settings.UserAgent(&mut current)?;
        Ok(take_pwstr(current))
    }
}

#[cfg(windows)]
pub(super) fn configure(view: &super::WebView, mobile: bool) -> windows::core::Result<()> {
    use webview2_com::Microsoft::Web::WebView2::Win32::ICoreWebView2Settings2;
    use windows::core::{HSTRING, Interface};
    use wry::WebViewExtWindows;
    unsafe {
        let settings = view
            .controller()
            .CoreWebView2()?
            .Settings()?
            .cast::<ICoreWebView2Settings2>()?;
        if let Some(clean) = layout_agent(&current_agent(view)?, mobile) {
            settings.SetUserAgent(&HSTRING::from(clean))?;
        }
    }
    Ok(())
}

#[cfg(any(windows, test))]
fn includes_host_brand(value: &str) -> bool {
    value
        .split('"')
        .skip(1)
        .step_by(2)
        .any(|brand| brand.split_ascii_whitespace().any(product))
}

#[cfg(windows)]
pub(super) fn minimize(
    request: &webview2_com::Microsoft::Web::WebView2::Win32::ICoreWebView2WebResourceRequest,
    language: Option<&str>,
) -> windows::core::Result<()> {
    use webview2_com::take_pwstr;
    use windows::core::{BOOL, HSTRING, PWSTR, w};
    unsafe {
        let headers = request.Headers()?;
        if let Some(value) = language {
            headers.SetHeader(w!("Accept-Language"), &HSTRING::from(value))?;
        }
        // Never discard an application-authored XHR marker. Only our package
        // name is private. Optional brand hints are omitted, never forged.
        for (name, package) in [
            (w!("X-Requested-With"), true),
            (w!("Sec-CH-UA"), false),
            (w!("Sec-CH-UA-Full-Version-List"), false),
        ] {
            let mut present = BOOL::default();
            headers.Contains(name, &mut present)?;
            if !present.as_bool() {
                continue;
            }
            let mut raw = PWSTR::null();
            headers.GetHeader(name, &mut raw)?;
            let value = take_pwstr(raw);
            let omit = if package {
                product(value.trim())
            } else {
                includes_host_brand(&value)
            };
            if omit {
                headers.RemoveHeader(name)?;
            }
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn keeps_native_products_and_removes_only_embedder_labels() {
        let engine = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/617.1 (KHTML, like Gecko) Version/18.0 Safari/617.1";
        assert_eq!(user_agent(engine), None);
        assert_eq!(layout_agent(engine, false), None);
        let mobile = layout_agent(engine, true).unwrap();
        assert!(mobile.contains("Mobile Safari/617.1"));
        assert!(!mobile.contains("X11"));
        assert_eq!(
            user_agent(&format!("{engine} Wry/1.2 MediaManager/0.1.0")).as_deref(),
            Some(engine)
        );
        let win = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/141.0.0.0 Safari/537.36 Edg/141.0.0.0";
        assert_eq!(
            user_agent(&format!("{win} WebView2/141")).as_deref(),
            Some(win)
        );
        assert_eq!(user_agent("WebView2/141"), None);
        assert_eq!(
            user_agent(&format!("{win} EdgWebView2/141 MediaManager-Client/2")).as_deref(),
            Some(win)
        );
        assert!(!product("XMLHttpRequest"));
        assert!(!includes_host_brand(
            r#""Chromium";v="141", "Microsoft Edge";v="141""#
        ));
        assert!(includes_host_brand(
            r#""Chromium";v="141", "Microsoft Edge WebView2";v="141""#
        ));
    }
}
