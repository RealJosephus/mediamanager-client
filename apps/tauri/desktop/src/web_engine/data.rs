//! Website data operations always use a view belonging to the caller's store.
//! The player and other plugins' stores are never candidates for removal.
use super::{Profile, Reply, SystemWebViewBackend, WebView, WebviewWindow, error};
use serde::Deserialize;
use serde_json::{Value, json};

pub(super) type Sender = tauri::async_runtime::Sender<Reply>;

#[derive(Deserialize, Clone)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct Probe {
    origin: String,
    cookie_names: Vec<String>,
}

impl Probe {
    pub(super) fn allowed(&self, sites: Option<&[String]>) -> bool {
        sites.is_some()
            && super::within_site(&self.origin, sites)
            && tauri::Url::parse(&self.origin)
                .is_ok_and(|url| url.origin().ascii_serialization() == self.origin)
            && !self.origin.contains('*')
            && (1..=8).contains(&self.cookie_names.len())
            && self.cookie_names.iter().all(|n| {
                (1..=128).contains(&n.len())
                    && n.bytes()
                        .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'_' | b'-'))
            })
    }
}

// Read only names in this partition. Never send a cookie or its value over IPC.
#[cfg(target_os = "linux")]
pub(super) fn authentication(view: &WebView, probe: Probe, tx: Sender) -> Result<(), String> {
    use webkit2gtk::{CookieManagerExt, WebViewExt, WebsiteDataManagerExt, gio};
    use wry::WebViewExtUnix;
    let manager = view
        .webview()
        .website_data_manager()
        .and_then(|store| store.cookie_manager())
        .ok_or("Missing cookie manager")?;
    let Probe {
        origin,
        cookie_names,
    } = probe;
    manager.cookies(&origin, None::<&gio::Cancellable>, move |cookies| {
        let reply = cookies
            .map(|cookies| {
                let present = cookies.into_iter().any(|mut c| {
                    c.name()
                        .is_some_and(|name| cookie_names.iter().any(|key| key == name.as_str()))
                });
                json!({"authenticated": present})
            })
            .map_err(error);
        let _ = tx.try_send(reply);
    });
    Ok(())
}

#[cfg(windows)]
pub(super) fn authentication(view: &WebView, probe: Probe, tx: Sender) -> Result<(), String> {
    use webview2_com::{
        GetCookiesCompletedHandler, Microsoft::Web::WebView2::Win32::ICoreWebView2_2, take_pwstr,
    };
    use windows::core::{HSTRING, Interface, PWSTR};
    use wry::WebViewExtWindows;
    let Probe {
        origin,
        cookie_names,
    } = probe;
    unsafe {
        let manager = view
            .controller()
            .CoreWebView2()
            .map_err(error)?
            .cast::<ICoreWebView2_2>()
            .map_err(error)?
            .CookieManager()
            .map_err(error)?;
        manager
            .GetCookies(
                &HSTRING::from(origin),
                &GetCookiesCompletedHandler::create(Box::new(move |result, list| {
                    let present = (|| -> windows::core::Result<bool> {
                        result?;
                        if let Some(list) = list {
                            let mut count = 0;
                            list.Count(&mut count)?;
                            for index in 0..count {
                                let mut name = PWSTR::null();
                                list.GetValueAtIndex(index)?.Name(&mut name)?;
                                if cookie_names.contains(&take_pwstr(name)) {
                                    return Ok(true);
                                }
                            }
                        }
                        Ok(false)
                    })();
                    let _ = tx.try_send(
                        present
                            .map(|found| json!({"authenticated": found}))
                            .map_err(error),
                    );
                    Ok(())
                })),
            )
            .map_err(error)
    }
}

#[cfg(target_os = "macos")]
pub(super) fn authentication(view: &WebView, probe: Probe, tx: Sender) -> Result<(), String> {
    use std::ffi::{CString, c_char, c_void};
    use wry::WebViewExtMacOS;
    unsafe extern "C" {
        fn mm_check_profile(
            view: *const c_void,
            origin: *const c_char,
            names: *const c_char,
            context: *mut c_void,
            done: extern "C" fn(*mut c_void, bool),
        );
    }
    extern "C" fn done(context: *mut c_void, present: bool) {
        let tx = unsafe { Box::from_raw(context.cast::<Sender>()) };
        let _ = tx.try_send(Ok(json!({"authenticated": present})));
    }
    let origin = CString::new(probe.origin).map_err(error)?;
    let names = CString::new(probe.cookie_names.join(",")).map_err(error)?;
    let web = view.webview();
    unsafe {
        mm_check_profile(
            std::ptr::from_ref(&*web).cast(),
            origin.as_ptr(),
            names.as_ptr(),
            Box::into_raw(Box::new(tx)).cast(),
            done,
        );
    }
    Ok(())
}

#[derive(Deserialize, Clone, Copy, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
enum Kind {
    All,
    Cookies,
    Storage,
    Cache,
}

#[derive(Deserialize)]
pub(in crate::web_engine) struct Selection {
    kind: Kind,
    site: Option<String>,
    hours: Option<u32>,
}

pub(super) fn capabilities() -> Value {
    let kinds = ["all", "cookies", "storage", "cache"];
    #[cfg(target_os = "linux")]
    let recent: &[&str] = &["storage", "cache"]; // WebKitGTK ignores cookies for nonzero timespans.
    #[cfg(not(target_os = "linux"))]
    let recent = &kinds;
    #[cfg(windows)]
    let (scope, by_site) = ("origin", &["cookies", "storage"]);
    #[cfg(not(windows))]
    let (scope, by_site) = ("record", &kinds);
    json!({"kinds": kinds, "recent": recent, "bySite": by_site, "siteScope": scope})
}

impl Selection {
    fn validate(&self) -> Result<(), String> {
        if let Some(hours) = self.hours {
            if self.site.is_some() || !matches!(hours, 1 | 24 | 168 | 672) {
                return Err("Invalid time range".into());
            }
            #[cfg(target_os = "linux")]
            if matches!(self.kind, Kind::Cookies | Kind::All) {
                return Err("Timed cookie deletion is unavailable".into());
            }
        }
        if let Some(site) = &self.site {
            if site.trim().is_empty() || site.len() > 2048 || site.contains('\0') {
                return Err("Invalid site".into());
            }
            #[cfg(windows)]
            if !matches!(self.kind, Kind::Cookies | Kind::Storage)
                || super::permitted_url(site)
                    .and_then(|u| tauri::Url::parse(&u).ok())
                    .is_none_or(|u| u.origin().ascii_serialization() != *site)
            {
                return Err("Invalid origin selection".into());
            }
        }
        Ok(())
    }
}

impl SystemWebViewBackend {
    pub(super) fn manage_data(
        &mut self,
        window: &WebviewWindow,
        profile: Profile,
        selection: Option<Selection>,
        tx: Sender,
    ) -> Result<(), String> {
        self.profile_key(&profile)?;
        if !super::named_stores() {
            return Err("Cannot erase a shared WebKit store".into());
        }
        if let Some(filter) = &selection {
            filter.validate()?;
        }
        if self
            .partitions
            .get(&profile.id)
            .is_some_and(|p| p.ephemeral != profile.ephemeral)
        {
            return Err("Partition mode mismatch".into());
        }
        let existing = self
            .tabs
            .values()
            .chain(self.maintenance.iter())
            .find(|tab| tab.profile == profile.id && !tab.events.borrow().crashed);
        if let Some(tab) = existing {
            return operate(&tab.view, selection, tx);
        }
        // A profile may have no tabs, including just after an application restart.
        // Keep the controller alive until its asynchronous callback returns.
        let tab = self.build(window, &profile)?;
        operate(&tab.view, selection, tx)?;
        self.maintenance = Some(tab);
        Ok(())
    }
}

#[cfg(target_os = "linux")]
fn operate(view: &WebView, selection: Option<Selection>, tx: Sender) -> Result<(), String> {
    use webkit2gtk::{
        WebViewExt, WebsiteDataManagerExt, WebsiteDataManagerExtManual, WebsiteDataTypes as Data,
        gio, glib,
    };
    use wry::WebViewExtUnix;
    let manager = view
        .webview()
        .website_data_manager()
        .ok_or("Missing website data manager")?;
    let cancel = None::<&gio::Cancellable>;
    let types = match selection.as_ref().map(|s| s.kind).unwrap_or(Kind::All) {
        Kind::All => Data::ALL,
        Kind::Cookies => Data::COOKIES,
        Kind::Cache => Data::MEMORY_CACHE | Data::DISK_CACHE,
        Kind::Storage => {
            Data::LOCAL_STORAGE
                | Data::SESSION_STORAGE
                | Data::WEBSQL_DATABASES
                | Data::INDEXEDDB_DATABASES
                | Data::SERVICE_WORKER_REGISTRATIONS
                | Data::DOM_CACHE
                | Data::OFFLINE_APPLICATION_CACHE
        }
    };
    let reply = tx.clone();
    let done = move |result: Result<(), glib::Error>| {
        let _ = reply.try_send(result.map(|_| Value::Null).map_err(error));
    };
    if let Some(Selection {
        hours, site: None, ..
    }) = &selection
    {
        let span = glib::TimeSpan(i64::from(hours.unwrap_or(0)) * 3_600_000_000);
        manager.clear(types, span, cancel, done);
    } else {
        let store = manager.clone();
        manager.fetch(types, cancel, move |result| {
            let records = match result {
                Ok(data) => data,
                Err(reason) => {
                    let _ = tx.try_send(Err(error(reason)));
                    return;
                }
            };
            if let Some(site) = selection.and_then(|s| s.site) {
                let matches: Vec<_> = records
                    .iter()
                    .filter(|r| r.name().as_deref() == Some(site.as_str()))
                    .collect();
                if matches.is_empty() {
                    let _ = tx.try_send(Err("No matching stored data".into()));
                } else {
                    store.remove(types, &matches, None::<&gio::Cancellable>, done);
                }
            } else {
                let names: Vec<_> = records
                    .iter()
                    .filter_map(|r| r.name().map(|name| name.to_string()))
                    .collect();
                let _ = tx.try_send(Ok(json!({"items": names})));
            }
        });
    }
    Ok(())
}

#[cfg(windows)]
fn operate(view: &WebView, selection: Option<Selection>, tx: Sender) -> Result<(), String> {
    use webview2_com::{
        CallDevToolsProtocolMethodCompletedHandler, ClearBrowsingDataCompletedHandler,
        Microsoft::Web::WebView2::Win32::*,
    };
    use windows::core::{HSTRING, Interface, w};
    use wry::WebViewExtWindows;
    let filter = selection.ok_or("Select a web origin")?;
    unsafe {
        let web = view.controller().CoreWebView2().map_err(error)?;
        if let Some(site) = filter.site {
            let types = match filter.kind {
                Kind::Storage => {
                    "local_storage,indexeddb,websql,service_workers,cache_storage,file_systems"
                }
                Kind::Cookies => "cookies",
                _ => return Err("Unsupported origin data type".into()),
            };
            let params = json!({"origin":site,"storageTypes":types}).to_string();
            return web
                .CallDevToolsProtocolMethod(
                    w!("Storage.clearDataForOrigin"),
                    &HSTRING::from(params),
                    &CallDevToolsProtocolMethodCompletedHandler::create(Box::new(
                        move |result, _| {
                            let _ = tx.try_send(result.map(|_| Value::Null).map_err(error));
                            Ok(())
                        },
                    )),
                )
                .map_err(error);
        }
        let profile = web
            .cast::<ICoreWebView2_13>()
            .map_err(error)?
            .Profile()
            .map_err(error)?
            .cast::<ICoreWebView2Profile2>()
            .map_err(error)?;
        let kinds = match filter.kind {
            Kind::All => COREWEBVIEW2_BROWSING_DATA_KINDS(
                COREWEBVIEW2_BROWSING_DATA_KINDS_ALL_SITE.0
                    | COREWEBVIEW2_BROWSING_DATA_KINDS_DISK_CACHE.0,
            ),
            Kind::Storage => COREWEBVIEW2_BROWSING_DATA_KINDS_ALL_DOM_STORAGE,
            Kind::Cookies => COREWEBVIEW2_BROWSING_DATA_KINDS_COOKIES,
            Kind::Cache => COREWEBVIEW2_BROWSING_DATA_KINDS_DISK_CACHE,
        };
        let done = ClearBrowsingDataCompletedHandler::create(Box::new(move |result| {
            let _ = tx.try_send(result.map(|_| Value::Null).map_err(error));
            Ok(())
        }));
        if let Some(hours) = filter.hours {
            let now = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map_err(error)?
                .as_secs_f64();
            profile
                .ClearBrowsingDataInTimeRange(kinds, now - f64::from(hours) * 3600.0, now, &done)
                .map_err(error)
        } else {
            profile.ClearBrowsingData(kinds, &done).map_err(error)
        }
    }
}

#[cfg(target_os = "macos")]
fn operate(view: &WebView, selection: Option<Selection>, tx: Sender) -> Result<(), String> {
    use std::ffi::{CStr, CString, c_char, c_void};
    use wry::WebViewExtMacOS;
    unsafe extern "C" {
        fn mm_web_data(
            webview: *const c_void,
            kind: u32,
            site: *const c_char,
            hours: u32,
            context: *mut c_void,
            complete: extern "C" fn(*mut c_void, *const c_char),
        );
    }
    extern "C" fn complete(context: *mut c_void, response: *const c_char) {
        // The block returns once, copying its JSON before the autorelease pool drains.
        let tx = unsafe { Box::from_raw(context.cast::<Sender>()) };
        let result = if response.is_null() {
            Err("No matching stored data".to_string())
        } else {
            serde_json::from_slice(unsafe { CStr::from_ptr(response) }.to_bytes()).map_err(error)
        };
        let _ = tx.try_send(result);
    }
    let kind = match selection.as_ref().map(|s| s.kind) {
        None => 0,
        Some(Kind::All) => 1,
        Some(Kind::Cookies) => 2,
        Some(Kind::Storage) => 3,
        Some(Kind::Cache) => 4,
    };
    let hours = selection.as_ref().and_then(|s| s.hours).unwrap_or(0);
    let site = CString::new(selection.and_then(|s| s.site).unwrap_or_default()).map_err(error)?;
    let web = view.webview();
    unsafe {
        mm_web_data(
            std::ptr::from_ref(&*web).cast(),
            kind,
            site.as_ptr(),
            hours,
            Box::into_raw(Box::new(tx)).cast(),
            complete,
        );
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn rejects_scope_widening() {
        for (site, hours) in [
            (Some("".into()), None),
            (Some("https://example.org".into()), Some(1)),
            (None, Some(0)),
            (None, Some(3)),
        ] {
            assert!(
                Selection {
                    kind: Kind::Storage,
                    site,
                    hours
                }
                .validate()
                .is_err()
            );
        }
        assert!(
            Selection {
                kind: Kind::Storage,
                site: None,
                hours: Some(24)
            }
            .validate()
            .is_ok()
        );
    }
}
