//! An isolated site may describe its video rectangle. Only the player window
//! can open media and the current native tab supplies the request context.
use mediamanager_native_playback::SiteRequest;
use serde::Deserialize;

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub(crate) struct PageSource {
    tab_id: String,
    url: String,
    video: Option<String>,
}

#[cfg(not(windows))]
pub(crate) fn site_request(source: PageSource, _: &tauri::Url) -> Result<SiteRequest, String> {
    let _ = (source.tab_id, source.url, source.video);
    Err("Inline video unavailable".into())
}

#[cfg(windows)]
fn visible<'a>(
    engine: &'a super::SystemWebViewBackend,
    id: &str,
) -> Result<&'a super::Tab, String> {
    let tab = engine.tab(id)?;
    if engine.visible.as_deref() != Some(id)
        || engine.covered
        || tab.events.borrow().crashed
        || tab.certificate.snapshot().is_some()
    {
        return Err("Inactive site".into());
    }
    // The general browser has no navigation allowlist. Only the built-in
    // video adapters can use the native surface there.
    if tab.site_hosts.is_none() {
        let current = tab.view.url().map_err(super::error)?;
        let page = tauri::Url::parse(&current).map_err(super::error)?;
        if !mediamanager_plugin_policy::allows_page_media(&page, &[]) {
            return Err("Unsupported player host".into());
        }
    }
    Ok(tab)
}

#[cfg(windows)]
pub(crate) fn site_request(source: PageSource, media: &tauri::Url) -> Result<SiteRequest, String> {
    super::ENGINE.with(|state| {
        let engine = state.try_borrow().map_err(super::error)?;
        let tab = visible(&engine, &source.tab_id)?;
        let current = tab.view.url().map_err(super::error)?;
        if current != source.url || !super::within_site(&current, tab.site_hosts.as_deref()) {
            return Err("Page changed".into());
        }
        let video = source
            .video
            .as_deref()
            .map(tauri::Url::parse)
            .transpose()
            .map_err(super::error)?;
        let page = tauri::Url::parse(&current).map_err(super::error)?;
        let resources = [media, video.as_ref().unwrap_or(media)];
        if !mediamanager_plugin_policy::allows_page_media(&page, &resources) {
            return Err("Invalid site video".into());
        }
        Ok(SiteRequest {
            page,
            user_agent: super::headers::current_agent(&tab.view).map_err(super::error)?,
            language: tab.accept_language.clone(),
            video,
        })
    })
}

#[cfg(windows)]
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct VideoRect {
    x: f64,
    y: f64,
    width: f64,
    height: f64,
    viewport: f64,
}

#[cfg(windows)]
pub(super) fn present(
    engine: &super::SystemWebViewBackend,
    id: &str,
    rect: Option<VideoRect>,
) -> Result<(), String> {
    use crate::platform::Placement;
    use windows_sys::Win32::Foundation::RECT;
    let Some(rect) = rect else {
        if let Ok(tab) = engine.tab(id) {
            tab.inline_playback.set(false);
            if engine.visible.as_deref() == Some(id) {
                tab.suspend(false)?;
            }
            tab.view
                .set_background_color((255, 255, 255, 255))
                .map_err(super::error)?;
        }
        return Ok(());
    };
    let tab = visible(engine, id)?;
    let bounds = tab.view.bounds().map_err(super::error)?;
    let pos = bounds.position.to_physical::<i32>(1.0);
    let size = bounds.size.to_physical::<i32>(1.0);
    // The document zoom may differ from both window DPI and the shell zoom.
    let scale = f64::from(size.width) / rect.viewport;
    if !(0.1..=16.0).contains(&scale)
        || ![rect.x, rect.y, rect.width, rect.height]
            .iter()
            .all(|n| n.is_finite() && (n * scale).abs() <= 1_000_000.0)
        || !(1.0..=32768.0).contains(&(rect.width * scale))
        || !(1.0..=32768.0).contains(&(rect.height * scale))
    {
        return Err("Invalid video bounds".into());
    }
    let px = |n: f64| (n * scale).round() as i32;
    let placement = Placement {
        viewport: RECT {
            left: pos.x,
            top: pos.y,
            right: pos.x + size.width,
            bottom: pos.y + size.height,
        },
        video: RECT {
            left: pos.x + px(rect.x),
            top: pos.y + px(rect.y),
            right: pos.x + px(rect.x + rect.width),
            bottom: pos.y + px(rect.y + rect.height),
        },
    };
    // The host unmutes mpv only after this call completes. Silence the
    // renderer itself, including iframes or a site restarting another tag.
    tab.suspend(true)?;
    tab.inline_playback.set(true);
    tab.view
        .set_background_color((0, 0, 0, 0))
        .map_err(super::error)?;
    crate::with_player(|state| {
        state.player.surface().present(Some(placement));
        Ok(())
    })
}

// Only subtract the actual popover from the child window. Hidden WebViews
// stop painting and can suspend media, which is incorrect for toolbar menus.
#[cfg(windows)]
impl super::Tab {
    pub(super) fn menu_clip(&self, bounds: Option<[i32; 5]>) -> Result<(), String> {
        use windows_sys::Win32::Foundation::RECT;
        use windows_sys::Win32::Graphics::Gdi::{
            CombineRgn, CreateRectRgn, CreateRoundRectRgn, DeleteObject, RGN_DIFF, SetWindowRgn,
        };
        use windows_sys::Win32::UI::Input::KeyboardAndMouse::EnableWindow;
        use windows_sys::Win32::UI::WindowsAndMessaging::GetClientRect;
        use wry::WebViewExtWindows;
        let hwnd = self.view.hwnd().0;
        unsafe {
            if let Some([l, t, r, b, diameter]) = bounds {
                let mut area = RECT::default();
                if GetClientRect(hwnd, &mut area) == 0
                    || l >= r
                    || t >= b
                    || !(0..=512).contains(&diameter)
                {
                    return Err("Invalid menu rectangle".into());
                }
                let visible = CreateRectRgn(0, 0, area.right, area.bottom);
                let menu = CreateRoundRectRgn(l, t, r, b, diameter, diameter);
                let ok = !visible.is_null()
                    && !menu.is_null()
                    && CombineRgn(visible, visible, menu, RGN_DIFF) != 0;
                DeleteObject(menu);
                // On success the system owns the region.
                if !ok || SetWindowRgn(hwnd, visible, 1) == 0 {
                    DeleteObject(visible);
                    return Err("Could not clip page".into());
                }
                EnableWindow(hwnd, 0);
            } else {
                EnableWindow(hwnd, 1);
                SetWindowRgn(hwnd, std::ptr::null_mut(), 1);
            }
        }
        self.menu_clipped.set(bounds.is_some());
        Ok(())
    }
}

#[cfg(target_os = "macos")]
impl super::Tab {
    pub(super) fn menu_clip(&self, bounds: Option<[i32; 5]>) -> Result<(), String> {
        use wry::WebViewExtMacOS;
        unsafe extern "C" {
            fn mm_page_behind_panel(view: *const std::ffi::c_void, behind: bool) -> bool;
        }
        let web = self.view.webview();
        let behind = bounds.is_some();
        if self.menu_clipped.get() != behind
            && !unsafe { mm_page_behind_panel(std::ptr::from_ref(&*web).cast(), behind) }
        {
            return Err("Missing panel".into());
        }
        self.menu_clipped.set(behind);
        Ok(())
    }
}

#[cfg(target_os = "linux")]
impl super::Tab {
    pub(super) fn menu_clip(&self, bounds: Option<[i32; 5]>) -> Result<(), String> {
        use gtk::cairo::{RectangleInt, Region};
        use gtk::prelude::*;
        use wry::WebViewExtUnix;
        let web = self.view.webview();
        // GtkOverlay allocates the Fixed its own input window. Clip that
        // window, never the application's shared toplevel.
        let layer = web.parent().ok_or("Missing page layer")?;
        let window = layer.window().ok_or("Missing overlay window")?;
        if layer.toplevel().and_then(|w| w.window()).as_ref() == Some(&window)
            || layer.parent().and_then(|w| w.window()).as_ref() == Some(&window)
        {
            return Err("No independent page window".into());
        }
        if let Some([l, t, r, b, _]) = bounds {
            let scale = layer.scale_factor().max(1);
            let visible =
                Region::create_rectangle(&RectangleInt::new(0, 0, window.width(), window.height()));
            let x = l.div_euclid(scale);
            let y = t.div_euclid(scale);
            let right = r.saturating_add(scale - 1).div_euclid(scale);
            let bottom = b.saturating_add(scale - 1).div_euclid(scale);
            visible
                .subtract_rectangle(&RectangleInt::new(
                    x,
                    y,
                    right.saturating_sub(x),
                    bottom.saturating_sub(y),
                ))
                .map_err(|e| e.to_string())?;
            window.shape_combine_region(Some(&visible), 0, 0);
            window.input_shape_combine_region(&Region::create(), 0, 0);
        } else {
            window.shape_combine_region(None, 0, 0);
            // GDK takes NULL to resume following the window's size. The
            // safe wrapper only accepts a region of fixed dimensions.
            use gtk::glib::translate::ToGlibPtr;
            unsafe {
                gtk::gdk::ffi::gdk_window_input_shape_combine_region(
                    window.to_glib_none().0,
                    std::ptr::null_mut(),
                    0,
                    0,
                );
            }
        }
        self.menu_clipped.set(bounds.is_some());
        Ok(())
    }
}
