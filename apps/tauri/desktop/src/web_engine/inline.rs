//! An isolated site may describe its video rectangle. Only the player window
//! can open media and the current native tab supplies the request context.
use mediamanager_native_playback::SiteRequest;
use serde::Deserialize;

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub(crate) struct PageSource {
    tab_id: String,
    url: String,
}

#[cfg(not(windows))]
pub(crate) fn site_request(source: PageSource) -> Result<SiteRequest, String> {
    let _ = (source.tab_id, source.url);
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
        || tab.site_hosts.is_none()
        || tab.events.borrow().crashed
        || tab.certificate.snapshot().is_some()
    {
        return Err("Inactive site".into());
    }
    Ok(tab)
}

#[cfg(windows)]
pub(crate) fn site_request(source: PageSource) -> Result<SiteRequest, String> {
    super::ENGINE.with(|state| {
        let engine = state.try_borrow().map_err(super::error)?;
        let tab = visible(&engine, &source.tab_id)?;
        let current = tab.view.url().map_err(super::error)?;
        if current != source.url || !super::within_site(&current, tab.site_hosts.as_deref()) {
            return Err("Page changed".into());
        }
        Ok(SiteRequest {
            page: tauri::Url::parse(&current).map_err(super::error)?,
            user_agent: super::headers::current_agent(&tab.view).map_err(super::error)?,
            language: tab.accept_language.clone(),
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
    tab.view
        .set_background_color((0, 0, 0, 0))
        .map_err(super::error)?;
    crate::with_player(|state| {
        state.player.surface().present(Some(placement));
        Ok(())
    })
}
