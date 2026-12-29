//! Actions initiated by the trusted browser chrome on the visible child view.
use super::{Reply, WebView, data::Sender, error, json};
use base64::{Engine as _, engine::general_purpose::STANDARD};
use std::ffi::OsStr;
use std::process::Command;

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum PageTool {
    Print,
    Screenshot,
    Devtools,
}

const OWNER_ARG: &str = "--private-browser=";

fn valid_workspace(id: &str) -> bool {
    (3..=64).contains(&id.len())
        && !id.starts_with('-')
        && !id.ends_with('-')
        && id
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
}

// Keep the bare flag for an explicit launch of the default browser. A malformed
// owner must never turn into a default launch or a local file argument.
pub(crate) fn private_browser_argument(arg: &OsStr) -> Result<bool, String> {
    if !arg.as_encoded_bytes().starts_with(OWNER_ARG.as_bytes()) {
        return Ok(arg == "--private-browser");
    }
    if !arg
        .to_str()
        .and_then(|value| value.strip_prefix(OWNER_ARG))
        .is_some_and(valid_workspace)
    {
        return Err("Invalid private workspace".into());
    }
    Ok(true)
}

pub(super) fn private_window() -> bool {
    std::env::args_os()
        .skip(1)
        .any(|arg| private_browser_argument(&arg) == Ok(true))
}

pub(super) fn private_workspace() -> Option<String> {
    std::env::args_os()
        .skip(1)
        .find_map(|arg| arg.to_str()?.strip_prefix(OWNER_ARG).map(str::to_owned))
}

fn private_argument(scope: &str) -> Result<String, String> {
    let owner = scope
        .strip_suffix("::default")
        .filter(|id| valid_workspace(id))
        .ok_or("Invalid browser scope")?;
    Ok(format!("{OWNER_ARG}{owner}"))
}

pub(super) fn open_private_window(scope: &str) -> Result<(), String> {
    // Each process owns one player and one native web stage. An independent
    // window therefore never hibernates the opener or takes over its tabs.
    let mut command = Command::new(std::env::current_exe().map_err(error)?);
    command.arg(private_argument(scope)?);
    if std::env::args_os()
        .skip(1)
        .any(|arg| arg == "--software-gpu")
    {
        command.arg("--software-gpu");
    }
    launch(&mut command)
}

pub(super) fn open_folder(folder: &std::path::Path) -> Result<(), String> {
    #[cfg(windows)]
    let manager = std::env::var_os("SystemRoot")
        .map(std::path::PathBuf::from)
        .filter(|root| root.is_absolute())
        .ok_or("File manager unavailable")?
        .join("explorer.exe");
    #[cfg(target_os = "macos")]
    let manager = "/usr/bin/open";
    #[cfg(target_os = "linux")]
    let manager = "xdg-open";
    launch(Command::new(manager).arg(folder))
}

fn launch(command: &mut Command) -> Result<(), String> {
    let mut child = command.spawn().map_err(error)?;
    std::thread::spawn(move || {
        let _ = child.wait();
    });
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn private_process_inherits_only_the_active_browser_identity() {
        let arg = private_argument("other-browser::default").unwrap();
        assert_eq!(arg, "--private-browser=other-browser");
        assert_eq!(private_browser_argument(OsStr::new(&arg)), Ok(true));
        assert_eq!(
            private_browser_argument(OsStr::new("--private-browser")),
            Ok(true)
        );
        assert_eq!(private_browser_argument(OsStr::new("movie.mkv")), Ok(false));
        assert!(private_argument("other-browser::account").is_err());
        assert!(private_argument("other-browser::default::default").is_err());
        for id in [
            "",
            "ab",
            "-abc",
            "abc-",
            "aBc",
            "one/two",
            "abc::default",
            &"a".repeat(65),
        ] {
            let arg = format!("{OWNER_ARG}{id}");
            assert!(private_browser_argument(OsStr::new(&arg)).is_err());
        }
    }
}

pub(super) fn perform(view: &WebView, tool: PageTool, tx: Sender) -> Result<(), String> {
    match tool {
        PageTool::Screenshot => return screenshot(view, tx),
        PageTool::Print => print(view)?,
        PageTool::Devtools => view.open_devtools(),
    }
    let _ = tx.try_send(Ok(json!({})));
    Ok(())
}

const LIMIT: usize = 32 * 1024 * 1024;
fn png(data: &[u8]) -> Reply {
    if !data.starts_with(b"\x89PNG\r\n\x1a\n") || data.len() > LIMIT {
        return Err("Screenshot unavailable".into());
    }
    Ok(json!({ "png": STANDARD.encode(data) }))
}

#[cfg(not(windows))]
fn print(view: &WebView) -> Result<(), String> {
    view.print().map_err(error)
}

#[cfg(windows)]
fn print(view: &WebView) -> Result<(), String> {
    use webview2_com::Microsoft::Web::WebView2::Win32::*;
    use windows::core::Interface;
    use wry::WebViewExtWindows;
    unsafe {
        let core = view.controller().CoreWebView2().map_err(error)?;
        if let Ok(preview) = core.cast::<ICoreWebView2_16>() {
            return preview
                .ShowPrintUI(COREWEBVIEW2_PRINT_DIALOG_KIND_BROWSER)
                .map_err(error);
        }
    }
    view.print().map_err(error)
}

#[cfg(windows)]
fn screenshot(view: &WebView, tx: Sender) -> Result<(), String> {
    use webview2_com::{CapturePreviewCompletedHandler, Microsoft::Web::WebView2::Win32::*};
    use windows::Win32::{
        System::Com::{STREAM_SEEK_END, STREAM_SEEK_SET},
        UI::Shell::SHCreateMemStream,
    };
    use wry::WebViewExtWindows;
    unsafe {
        let stream = SHCreateMemStream(None).ok_or("Cannot create screenshot stream")?;
        let bytes = stream.clone();
        let handler = CapturePreviewCompletedHandler::create(Box::new(move |result| {
            let capture = || -> Reply {
                result.map_err(error)?;
                let mut size = 0;
                bytes
                    .Seek(0, STREAM_SEEK_END, Some(&mut size))
                    .map_err(error)?;
                if size == 0 || size > LIMIT as u64 {
                    return Err("Invalid screenshot size".into());
                }
                bytes.Seek(0, STREAM_SEEK_SET, None).map_err(error)?;
                let mut buffer = vec![0u8; size as usize];
                let mut count = 0;
                bytes
                    .Read(buffer.as_mut_ptr().cast(), size as u32, Some(&mut count))
                    .ok()
                    .map_err(error)?;
                if u64::from(count) != size {
                    return Err("Incomplete screenshot".into());
                }
                png(&buffer)
            };
            let _ = tx.try_send(capture());
            Ok(())
        }));
        view.controller()
            .CoreWebView2()
            .map_err(error)?
            .CapturePreview(
                COREWEBVIEW2_CAPTURE_PREVIEW_IMAGE_FORMAT_PNG,
                &stream,
                &handler,
            )
            .map_err(error)
    }
}

#[cfg(target_os = "linux")]
fn screenshot(view: &WebView, tx: Sender) -> Result<(), String> {
    use gtk::{gdk, gio, prelude::WidgetExt};
    use webkit2gtk::{SnapshotOptions, SnapshotRegion, WebViewExt};
    use wry::WebViewExtUnix;
    let web = view.webview();
    let bounds = web.allocation();
    web.snapshot(
        SnapshotRegion::Visible,
        SnapshotOptions::empty(),
        None::<&gio::Cancellable>,
        move |result| {
            let capture = || -> Reply {
                let surface = result.map_err(error)?;
                let pixels =
                    gdk::pixbuf_get_from_surface(&surface, 0, 0, bounds.width(), bounds.height())
                        .ok_or("Empty screenshot")?;
                png(&pixels.save_to_bufferv("png", &[]).map_err(error)?)
            };
            let _ = tx.try_send(capture());
        },
    );
    Ok(())
}

#[cfg(target_os = "macos")]
fn screenshot(view: &WebView, tx: Sender) -> Result<(), String> {
    use std::ffi::c_void;
    use wry::WebViewExtMacOS;
    unsafe extern "C" {
        fn mm_page_snapshot(
            view: *const c_void,
            context: *mut c_void,
            done: extern "C" fn(*mut c_void, *const u8, usize),
        );
    }
    extern "C" fn done(context: *mut c_void, data: *const u8, len: usize) {
        let tx = unsafe { Box::from_raw(context.cast::<Sender>()) };
        let bytes = if data.is_null() || len > LIMIT {
            &[]
        } else {
            unsafe { std::slice::from_raw_parts(data, len) }
        };
        let _ = tx.try_send(png(bytes));
    }
    let web = view.webview();
    unsafe {
        mm_page_snapshot(
            std::ptr::from_ref(&*web).cast(),
            Box::into_raw(Box::new(tx)).cast(),
            done,
        );
    }
    Ok(())
}
