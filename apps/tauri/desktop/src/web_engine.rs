//! Web content lives in raw Wry views. They have no Tauri webview, URL schemes,
//! IPC handler, player scripts or access to the player's WebContext.
mod certificates;
mod data;
mod downloads;
#[cfg(target_os = "macos")]
mod extensions;
mod filters;
mod find;
mod fullscreen;
mod headers;
mod inline;
#[cfg(target_os = "linux")]
mod input;
pub(super) use inline::{PageSource, Placement, site_request};
mod menu;
#[cfg(any(windows, target_os = "linux"))]
mod proxy;
mod shortcuts;
mod tools;
use serde::Deserialize;
use serde_json::{Value, json};
use std::cell::RefCell;
use std::collections::HashMap;
use std::path::PathBuf;
use std::rc::Rc;
use tauri::{Manager, Url, WebviewWindow};
pub(super) use tools::private_browser_argument;
use wry::{WebContext, WebView, WebViewBuilder};

type Reply = Result<Value, String>;

fn evaluate_exchange(view: &WebView, text: &str, tx: data::Sender) -> Result<(), String> {
    view.evaluate_script_with_callback(text, move |result| {
        let message = serde_json::from_str::<String>(&result).ok();
        let _ = tx.try_send(Ok(json!({"message":message})));
    })
    .map_err(error)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Profile {
    id: String,
    ephemeral: bool,
}

#[derive(Deserialize)]
pub(super) struct Permission {
    origin: String,
    popups: bool,
    downloads: bool,
}

#[derive(Default, Clone)]
struct SiteRules(Rc<RefCell<HashMap<String, Permission>>>);

impl SiteRules {
    fn replace(&self, permissions: Vec<Permission>) -> Result<(), String> {
        let mut next = HashMap::new();
        for rule in permissions {
            let origin = permitted_url(&rule.origin)
                .and_then(|u| Url::parse(&u).ok())
                .map(|url| url.origin().ascii_serialization())
                .ok_or("Invalid permission origin")?;
            if origin != rule.origin || next.insert(origin, rule).is_some() {
                return Err("Invalid permission origin".into());
            }
        }
        *self.0.borrow_mut() = next;
        Ok(())
    }

    fn allows(&self, url: &str, check: fn(&Permission) -> bool) -> bool {
        let Ok(url) = Url::parse(url) else {
            return false;
        };
        self.0
            .borrow()
            .get(&url.origin().ascii_serialization())
            .is_none_or(check)
    }
}

#[derive(Deserialize)]
pub(super) struct Bounds {
    x: u32,
    y: u32,
    width: u32,
    height: u32,
    #[cfg(target_os = "linux")]
    scale: Option<f64>,
}

#[derive(Deserialize)]
#[serde(
    tag = "operation",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub(super) enum Request {
    Capabilities,
    PrivateWindow,
    ClosePrivateWindow,
    PageTool {
        tab_id: String,
        url: String,
        tool: tools::PageTool,
    },
    #[cfg(target_os = "macos")]
    Extensions {
        profile: Profile,
        kind: String,
        id: Option<String>,
        tab_id: Option<String>,
        #[serde(default)]
        extension_labels: HashMap<String, String>,
    },
    Begin {
        scope: String,
    },
    Open {
        profile: Profile,
        tab_id: String,
        url: String,
        initialization: Option<String>,
        accept_language: Option<String>,
        user_agent: Option<String>,
        hardware_acceleration: Option<bool>,
        site_hosts: Option<Vec<String>>,
        content_mode: Option<String>,
        auth_probe: Option<data::Probe>,
    },
    Authentication {
        tab_id: String,
    },
    ScriptExchange {
        tab_id: String,
        text: String,
    },
    InlineVideo {
        tab_id: String,
        bounds: Option<inline::VideoRect>,
    },
    MenuClip {
        tab_id: String,
        #[serde(rename = "clip")]
        bounds: Option<[i32; 5]>,
    },
    Present {
        tab_id: Option<String>,
        bounds: Option<Bounds>,
        #[serde(default)]
        occluded: bool,
        #[serde(default)]
        pause_media: bool,
    },
    Read {
        tab_id: String,
    },
    CertificateDecision {
        tab_id: String,
        id: String,
        allow: bool,
    },
    ExitFullscreen {
        tab_id: String,
    },
    Navigate {
        tab_id: String,
        url: String,
    },
    Back {
        tab_id: String,
    },
    Forward {
        tab_id: String,
    },
    Reload {
        tab_id: String,
    },
    Stop {
        tab_id: String,
    },
    ClearMatches {
        tab_id: String,
    },
    Find {
        tab_id: String,
        text: String,
        backwards: bool,
    },
    Close {
        tab_id: String,
    },
    Hibernate {
        profile_id: String,
    },
    DeleteProfile {
        profile_id: String,
    },
    WebDataSites {
        profile: Profile,
    },
    SetSitePermissions {
        profile: Profile,
        permissions: Vec<Permission>,
    },
    SetFilterRules {
        text: String,
    },
    SetFilterExceptions {
        profile_id: String,
        hosts: Vec<String>,
    },
    ClearWebData {
        profile: Profile,
        #[serde(flatten)]
        selection: data::Selection,
    },
    DownloadTarget {
        tab_id: String,
        url: String,
        page: String,
    },
    ReadBookRange {
        profile_id: String,
        id: String,
        file_name: String,
        expected_bytes: u64,
        revision: String,
        offset: u64,
        length: u32,
    },
    DownloadFiles {
        profile_id: String,
        ids: Vec<String>,
    },
    Downloads {
        profile_id: String,
    },
    ForgetDownload {
        profile_id: String,
        id: String,
    },
    PlayDownload {
        profile_id: String,
        id: String,
        revision: String,
    },
    OpenDownloadFolder {
        profile_id: String,
        id: String,
    },
    DeleteDownload {
        profile_id: String,
        id: String,
        revision: String,
    },
    Shutdown,
}

fn error(e: impl std::fmt::Display) -> String {
    e.to_string()
}

fn permitted_url(value: &str) -> Option<String> {
    if value.len() > 32768 || value.chars().any(char::is_control) {
        return None;
    }
    let url = Url::parse(value).ok()?;
    let host = url.host_str()?.trim_end_matches('.');
    if !matches!(url.scheme(), "http" | "https")
        || !url.username().is_empty()
        || url.password().is_some()
        || host.is_empty()
        || matches!(
            host,
            "ipc.localhost" | "tauri.localhost" | "settings-frame.localhost" | "asset.localhost"
        )
    {
        return None;
    }
    Some(url.into())
}

fn key_valid(value: &str) -> bool {
    value.len() == 32
        && value
            .bytes()
            .all(|c| c.is_ascii_digit() || (b'a'..=b'f').contains(&c))
}

fn within_site(address: &str, sites: Option<&[String]>) -> bool {
    let Some(sites) = sites else {
        return true;
    };
    let Ok(url) = Url::parse(address.strip_prefix("blob:").unwrap_or(address)) else {
        return false;
    };
    url.scheme() == "https"
        && url.port().is_none()
        && url.host_str().is_some_and(|host| {
            sites.iter().any(|rule| match rule.strip_prefix("*.") {
                Some(domain) => {
                    host == domain
                        || host
                            .strip_suffix(domain)
                            .is_some_and(|prefix| prefix.ends_with('.'))
                }
                None => host == rule,
            })
        })
}

#[cfg(target_os = "macos")]
fn apple_web_proxy_endpoint() -> Result<Option<std::ffi::CString>, String> {
    if !named_stores() || mediamanager_outbound::current().is_system() {
        return Ok(None);
    }
    // Both explicit modes use the bridge. An empty WebKit override would
    // restore the system proxy even when the user requested direct traffic.
    std::ffi::CString::new(mediamanager_outbound::bridge()?)
        .map(Some)
        .map_err(|_| "Invalid local network bridge".into())
}

#[cfg(target_os = "macos")]
fn configure_apple_proxy(store: Option<&objc2_web_kit::WKWebsiteDataStore>) -> Result<(), String> {
    unsafe extern "C" {
        fn MMSetWebStoreProxy(
            store: *const std::ffi::c_void,
            endpoint: *const std::ffi::c_char,
        ) -> bool;
    }
    let proxy = apple_web_proxy_endpoint()?;
    let endpoint = proxy.as_ref().map_or(std::ptr::null(), |url| url.as_ptr());
    let store = store.map_or(std::ptr::null(), |value| std::ptr::from_ref(value).cast());
    // The configuration owns the store throughout this main-thread call.
    if !unsafe { MMSetWebStoreProxy(store, endpoint) } {
        return Err("WebKit proxy configuration failed".into());
    }
    Ok(())
}

#[cfg(target_os = "macos")]
pub(crate) fn refresh_apple_proxy() -> Result<(), String> {
    configure_apple_proxy(None)
}

fn named_stores() -> bool {
    #[cfg(target_os = "macos")]
    unsafe {
        unsafe extern "C" {
            fn mm_has_web_data_stores() -> bool;
        }
        mm_has_web_data_stores()
    }
    #[cfg(not(target_os = "macos"))]
    {
        true
    }
}

#[derive(Default)]
struct Events {
    tab_id: String,
    document: Option<String>,
    #[cfg(target_os = "linux")]
    fullscreen: bool,
    title: String,
    loading: bool,
    popups: Vec<String>,
    script_link: Option<String>,
    context_menu: Option<Value>,
    crashed: bool,
    requested_url: String,
}

struct Tab {
    certificate: Rc<certificates::Gate>,
    #[cfg(target_os = "linux")]
    exchanges: Rc<input::Exchanges>,
    view: Rc<WebView>,
    accept_language: Option<String>,
    #[cfg(target_os = "macos")]
    user_agent: Option<String>,
    auth_probe: Option<data::Probe>,
    site_hosts: Option<Vec<String>>,
    profile: String,
    events: Rc<RefCell<Events>>,
    suspended: std::cell::Cell<bool>,
    inline_playback: std::cell::Cell<bool>,
    menu_clipped: std::cell::Cell<bool>,
    search: find::Search,
}

impl Tab {
    fn load(&self, url: &str) -> Result<(), String> {
        self.certificate.navigate(url);
        if let Some(value) = self.accept_language.as_deref() {
            let mut headers = wry::http::HeaderMap::new();
            headers.insert(
                wry::http::header::ACCEPT_LANGUAGE,
                wry::http::HeaderValue::from_str(value).map_err(error)?,
            );
            self.view.load_url_with_headers(url, headers).map_err(error)
        } else {
            self.view.load_url(url).map_err(error)
        }
    }

    fn snapshot(&self) -> Reply {
        if self.events.borrow().crashed {
            let state = self.events.borrow();
            return Ok(json!({
                "url": state.requested_url, "title": state.title,
                "loading": false, "canGoBack": false, "canGoForward": false,
                "crashed": true, "popups": [],
            }));
        }
        let certificate = self.certificate.snapshot();
        let url = self.view.url().ok().and_then(|u| permitted_url(&u));
        let back = self.view.can_go_back().unwrap_or(false);
        let forward = self.view.can_go_forward().unwrap_or(false);
        let mut state = self.events.borrow_mut();
        #[cfg(target_os = "macos")]
        {
            state.context_menu = menu::take(&self.view);
        }
        Ok(json!({
            "url": url.as_ref().unwrap_or(&state.requested_url),
            "title": state.title,
            "loading": state.loading || certificate.is_some(),
            "certificate": certificate,
            "matches": self.search.snapshot(&self.view),
            "canGoBack": back,
            "canGoForward": forward,
            "crashed": state.crashed,
            "popups": std::mem::take(&mut state.popups),
            "scriptLink": state.script_link.take(),
            "contextMenu": state.context_menu.take(),
        }))
    }

    fn suspend(&self, enabled: bool) -> Result<(), String> {
        if self.suspended.get() == enabled || self.events.borrow().crashed {
            return Ok(());
        }
        // Silence the entire renderer, including cross-origin frames, before handing off audio.
        #[cfg(target_os = "linux")]
        {
            use webkit2gtk::WebViewExt;
            use wry::WebViewExtUnix;
            self.view.webview().set_is_muted(enabled);
        }
        #[cfg(windows)]
        {
            use webview2_com::Microsoft::Web::WebView2::Win32::ICoreWebView2_8;
            use windows::core::Interface;
            use wry::WebViewExtWindows;
            unsafe {
                self.view
                    .controller()
                    .CoreWebView2()
                    .map_err(error)?
                    .cast::<ICoreWebView2_8>()
                    .map_err(error)?
                    .SetIsMuted(enabled)
                    .map_err(error)?;
            }
        }
        #[cfg(target_os = "macos")]
        {
            use wry::WebViewExtMacOS;
            unsafe extern "C" {
                fn mm_suspend_page_media(view: *const std::ffi::c_void, enabled: bool);
            }
            let web = self.view.webview();
            unsafe {
                mm_suspend_page_media(std::ptr::from_ref(&*web).cast(), enabled);
            }
        }
        if enabled {
            let _ = self
                .view
                .evaluate_script("document.querySelectorAll('video,audio').forEach(m=>m.pause())");
        }
        self.suspended.set(enabled);
        Ok(())
    }

    fn hide(&self, pause_media: bool) -> Result<(), String> {
        if self.menu_clipped.get() {
            let _ = self.menu_clip(None);
        }
        if self.events.borrow().crashed {
            // The controller may already have disconnected from its process.
            let _ = self.view.set_visible(false);
            return Ok(());
        }
        if self.fullscreen() == Some(true) {
            let _ = self.exit_fullscreen();
        }
        if pause_media {
            self.suspend(true)?;
        }
        let _ = self.view.focus_parent();
        self.view.set_visible(false).map_err(error)
    }
}

struct Partition {
    context: WebContext,
    ephemeral: bool,
    #[cfg(target_os = "macos")]
    private_store: Option<objc2::rc::Retained<objc2_web_kit::WKWebsiteDataStore>>,
}

#[derive(Default)]
struct SystemWebViewBackend {
    tabs: HashMap<String, Tab>,
    #[cfg(target_os = "macos")]
    extensions: HashMap<String, extensions::Manager>,
    rules: HashMap<String, SiteRules>,
    filters: filters::Bank,
    maintenance: Option<Tab>,
    partitions: HashMap<String, Partition>,
    transfers: HashMap<String, downloads::Transfers>,
    visible: Option<String>,
    covered: bool,
    fullscreen: Option<fullscreen::WindowLease>,
    scope: Option<String>,
    private_stage: Option<uuid::Uuid>,
    #[cfg(target_os = "linux")]
    layer: Option<gtk::Fixed>,
}

thread_local! {
    static ENGINE: RefCell<SystemWebViewBackend> = RefCell::new(SystemWebViewBackend::default());
    #[cfg(target_os = "linux")]
    static WINDOW_CLOSED: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
}

#[cfg(target_os = "linux")]
pub(super) fn refresh_linux_proxy() -> Result<(), String> {
    ENGINE.with(|state| {
        let views = {
            let engine = state.try_borrow().map_err(|_| "Browser unavailable")?;
            engine
                .tabs
                .values()
                .chain(engine.maintenance.iter())
                .map(|tab| tab.view.clone())
                .collect::<Vec<_>>()
        };
        proxy::refresh(&views)
    })
}

#[cfg(target_os = "linux")]
pub(super) fn release_window() {
    WINDOW_CLOSED.set(true);
    // Drop child views and their contexts on the GTK thread while the main
    // window still owns its widgets. WebKit callbacks may reenter the engine.
    ENGINE.with(|state| {
        let Ok(mut backend) = state.try_borrow_mut() else {
            // A nested GTK loop closed the window during perform().
            return;
        };
        let mut retired = std::mem::take(&mut *backend);
        drop(backend);
        if let Some(lease) = retired.fullscreen.take() {
            lease.abandon();
        }
        retired.reset();
    });
}

#[cfg(target_os = "linux")]
fn layer(window: &WebviewWindow) -> Result<gtk::Fixed, String> {
    use gtk::prelude::*;
    let parent = window.gtk_window().map_err(error)?;
    let root = parent.child().ok_or("Missing GTK content")?;
    let overlay = gtk::Overlay::new();
    parent.remove(&root);
    overlay.add(&root);
    parent.add(&overlay);
    let layer = gtk::Fixed::new();
    layer.set_halign(gtk::Align::Start);
    layer.set_valign(gtk::Align::Start);
    overlay.add_overlay(&layer);
    overlay.show();
    Ok(layer)
}

fn profile_dir(window: &WebviewWindow, key: &str) -> Result<PathBuf, String> {
    Ok(window
        .path()
        .app_local_data_dir()
        .map_err(error)?
        .join("WebProfiles")
        .join(key))
}

impl SystemWebViewBackend {
    fn detach_viewport(&mut self) {
        self.fullscreen = None;
        self.covered = false;
        self.visible = None;
        #[cfg(target_os = "linux")]
        if let Some(layer) = &self.layer {
            use gtk::prelude::*;
            layer.hide();
        }
    }

    fn reset(&mut self) {
        self.detach_viewport();
        for (_, items) in self.transfers.drain() {
            items.retire();
        }
        #[cfg(target_os = "macos")]
        self.extensions.clear();
        self.tabs.clear();
        self.rules.clear();
        self.filters = filters::Bank::default();
        self.maintenance = None;
        self.partitions.clear();
        self.scope = None;
        self.private_stage = None;
    }

    fn key(&self, id: &str) -> Result<String, String> {
        if id != "default" && !key_valid(id) {
            return Err("Invalid partition".into());
        }
        let owner = self.scope.as_deref().ok_or("No active web stage")?;
        if let Some(stage) = self.private_stage {
            if id == "default" {
                return Err("Persistent partition unavailable in a private window".into());
            }
            // Even a reused profile ID must not resolve to a persistent store,
            // a download directory or a previous private window's partition.
            return Ok(format!(
                "{:x}",
                md5::compute(format!("{owner}\0private\0{stage}\0{id}"))
            ));
        }
        Ok(format!("{:x}", md5::compute(format!("{owner}\0{id}"))))
    }

    fn profile_key(&self, profile: &Profile) -> Result<String, String> {
        if self.private_stage.is_some() && !profile.ephemeral {
            return Err("Expected a private partition".into());
        }
        if profile.ephemeral && profile.id == "default" {
            return Err("Invalid private partition".into());
        }
        self.key(&profile.id)
    }

    fn build(&mut self, window: &WebviewWindow, profile: &Profile) -> Result<Tab, String> {
        self.build_with_script(window, profile, None, None, false, None, None)
    }

    fn build_with_script(
        &mut self,
        window: &WebviewWindow,
        profile: &Profile,
        initialization: Option<String>,
        site_hosts: Option<Vec<String>>,
        mobile: bool,
        accept_language: Option<String>,
        user_agent: Option<String>,
    ) -> Result<Tab, String> {
        if let Some(value) = &user_agent
            && (site_hosts.is_some()
                || value.is_empty()
                || value.len() > 2048
                || value.trim() != value
                || !value.bytes().all(|c| (32..=126).contains(&c)))
        {
            return Err("Invalid browser User-Agent".into());
        }
        if let Some(value) = &accept_language
            && (value.is_empty()
                || value.len() > 2304
                || !value
                    .bytes()
                    .all(|c| c.is_ascii_alphanumeric() || b"-, ;=.".contains(&c)))
        {
            return Err("Invalid website languages".into());
        }
        let key = self.profile_key(profile)?;
        if !profile.ephemeral && profile.id != "default" && !named_stores() {
            return Err("Named partitions are unavailable".into());
        }
        #[cfg(target_os = "linux")]
        if self.layer.is_none() {
            self.layer = Some(layer(window)?);
        }
        if !self.partitions.contains_key(&profile.id) {
            let context = if profile.ephemeral {
                #[cfg(target_os = "linux")]
                {
                    WebContext::new_ephemeral()
                }
                #[cfg(windows)]
                {
                    WebContext::new(Some(profile_dir(window, &key)?))
                }
                #[cfg(target_os = "macos")]
                {
                    WebContext::new(None)
                }
            } else {
                let dir = profile_dir(window, &key)?;
                std::fs::create_dir_all(&dir).map_err(error)?;
                WebContext::new(Some(dir))
            };
            self.partitions.insert(
                profile.id.clone(),
                Partition {
                    context,
                    ephemeral: profile.ephemeral,
                    #[cfg(target_os = "macos")]
                    private_store: None,
                },
            );
        }
        let slot = self.partitions.get_mut(&profile.id).ok_or("No partition")?;
        if slot.ephemeral != profile.ephemeral {
            return Err("Partition mode mismatch".into());
        }
        let events = Rc::new(RefCell::new(Events::default()));
        let title = events.clone();
        let script_links = events.clone();
        let popup = events.clone();
        let load = events.clone();
        let search = find::Search::default();
        let loading_search = search.clone();
        let rules = self.rules.entry(profile.id.clone()).or_default().clone();
        let popup_rules = rules.clone();
        let filtering = self.filters.page(profile.id.clone());
        let certificate = Rc::new(certificates::Gate::default());
        let certificate_nav = Rc::downgrade(&certificate);
        let navigating = filtering.clone();
        let loaded = filtering.clone();
        let sites = site_hosts.clone();
        let popup_sites = site_hosts.clone();
        let popup_window = window.clone();
        let builder = WebViewBuilder::new_with_web_context(&mut slot.context)
            .with_visible(false)
            .with_focused(false)
            .with_devtools(site_hosts.is_none())
            .with_navigation_handler(move |url| {
                if !downloads::allowed(&url) || !within_site(&url, sites.as_deref()) {
                    return false;
                }
                if sites.is_none()
                    && let Ok(link) = Url::parse(&url)
                    && link.scheme() == "https"
                    && link.path().to_ascii_lowercase().ends_with(".user.js")
                    && let Some(source) = permitted_url(&url)
                {
                    script_links.borrow_mut().script_link = Some(source);
                    return false;
                }
                if let Some(gate) = certificate_nav.upgrade() {
                    gate.navigate(&url);
                }
                navigating.navigate(&url, false);
                true
            })
            .with_permission_handler(|_| wry::PermissionResponse::Deny)
            .with_document_title_changed_handler(move |value| {
                title.borrow_mut().title = value.chars().take(512).collect();
            })
            .with_new_window_req_handler(move |url, _| {
                if let Some(url) = permitted_url(&url) {
                    let mut state = popup.borrow_mut();
                    if state.popups.len() < 8
                        && within_site(&url, popup_sites.as_deref())
                        && popup_rules.allows(
                            state.document.as_ref().unwrap_or(&state.requested_url),
                            |r| r.popups,
                        )
                    {
                        if popup_sites.is_some() {
                            // Return to the engine before navigating the opener. The user
                            // may have switched tabs or left the document in the meantime.
                            let window = popup_window.clone();
                            let id = state.tab_id.clone();
                            let opener = state.document.clone();
                            tauri::async_runtime::spawn(async move {
                                let _ = window.run_on_main_thread(move || {
                                    ENGINE.with(|state| {
                                        let Ok(engine) = state.try_borrow() else {
                                            return;
                                        };
                                        if engine.visible.as_deref() != Some(&id) {
                                            return;
                                        }
                                        if let Ok(tab) = engine.tab(&id)
                                            && tab.events.borrow().document == opener
                                            && !tab.events.borrow().crashed
                                            && tab.site_hosts.is_some()
                                            && within_site(&url, tab.site_hosts.as_deref())
                                        {
                                            let _ = tab.load(&url);
                                        }
                                    })
                                });
                            });
                        } else {
                            state.popups.push(url);
                        }
                    }
                }
                wry::NewWindowResponse::Deny
            })
            .with_on_page_load_handler(move |kind, url| {
                loaded.navigate(&url, matches!(kind, wry::PageLoadEvent::Finished));
                let mut state = load.borrow_mut();
                state.loading = matches!(kind, wry::PageLoadEvent::Started);
                if state.loading {
                    loading_search.invalidate();
                    state.title.clear();
                    state.context_menu = None;
                } else if let Some(url) = permitted_url(&url) {
                    state.document = Some(url);
                }
            });
        let builder = match user_agent.as_deref() {
            Some(agent) => builder.with_user_agent(agent),
            None => builder,
        };
        let builder = match initialization {
            Some(source) if source.len() <= 16 * 1024 * 1024 => {
                builder.with_initialization_script(source)
            }
            Some(_) => return Err("Script installation too large".into()),
            None => builder,
        };
        let builder = self
            .transfers
            .entry(profile.id.clone())
            .or_default()
            .attach(
                builder,
                downloads::directory(window, &key)?,
                profile.id.clone(),
                events.clone(),
                rules,
            );
        #[cfg(windows)]
        let builder = {
            use wry::WebViewBuilderExtWindows;
            builder
                .with_proxy_config(proxy::configuration()?)
                .with_profile_name(&key)
                .with_incognito(profile.ephemeral)
        };
        #[cfg(target_os = "macos")]
        let builder = {
            use objc2_foundation::{NSString, NSUUID};
            use objc2_web_kit::{WKWebViewConfiguration, WKWebsiteDataStore};
            use wry::{WebViewBuilderExtDarwin, WebViewBuilderExtMacos};
            let terminated = events.clone();
            let thread = objc2::MainThreadMarker::new().ok_or("Expected the AppKit thread")?;
            // Wry leaves store selection to the caller for custom configurations.
            // Keep the original UUID and never reuse a content controller across tabs.
            let config = unsafe {
                let config = WKWebViewConfiguration::new(thread);
                config.setApplicationNameForUserAgent(Some(&NSString::from_str("")));
                if profile.ephemeral {
                    let store = slot
                        .private_store
                        .get_or_insert_with(|| WKWebsiteDataStore::nonPersistentDataStore(thread));
                    config.setWebsiteDataStore(store);
                } else if named_stores() {
                    let id = NSUUID::from_bytes(md5::compute(key.as_bytes()).0);
                    config.setWebsiteDataStore(&WKWebsiteDataStore::dataStoreForIdentifier(
                        &id, thread,
                    ));
                    if let Some(manager) = self.extensions.get(&profile.id) {
                        manager.configure(&config);
                    }
                }
                configure_apple_proxy(Some(&config.websiteDataStore()))?;
                config
            };
            builder
                .with_incognito(profile.ephemeral)
                .with_webview_configuration(config)
                .with_on_web_content_process_terminate_handler(move || {
                    terminated.borrow_mut().crashed = true
                })
        };
        #[cfg(target_os = "linux")]
        let view = {
            use webkit2gtk::{SettingsExt, WebContextExt, WebViewExt};
            use wry::{WebViewBuilderExtUnix, WebViewExtUnix};
            let view = builder
                .build_gtk(self.layer.as_ref().ok_or("No web layer")?)
                .map_err(error)?;
            proxy::install(&view)?;
            if let (Some(value), Some(context)) = (&accept_language, view.webview().context()) {
                let tags: Vec<_> = value
                    .split(',')
                    .map(|part| part.split(';').next().unwrap_or_default().trim())
                    .collect();
                context.set_preferred_languages(&tags);
            }
            if let Some(settings) = view.webview().settings() {
                settings.set_enable_fullscreen(true);
            }
            let enter = events.clone();
            let parent = window.clone();
            view.webview().connect_enter_fullscreen(move |_| {
                enter.borrow_mut().fullscreen = true;
                fullscreen::changed(&parent);
                true
            });
            let leave = events.clone();
            let parent = window.clone();
            view.webview().connect_leave_fullscreen(move |_| {
                leave.borrow_mut().fullscreen = false;
                fullscreen::changed(&parent);
                true
            });
            let terminated = events.clone();
            view.webview().connect_web_process_terminated(move |_, _| {
                terminated.borrow_mut().crashed = true;
            });
            view
        };
        #[cfg(not(target_os = "linux"))]
        let view = builder.build_as_child(window).map_err(error)?;
        #[cfg(windows)]
        {
            use webview2_com::{
                ContainsFullScreenElementChangedEventHandler,
                Microsoft::Web::WebView2::Win32::{
                    COREWEBVIEW2_PROCESS_FAILED_KIND,
                    COREWEBVIEW2_PROCESS_FAILED_KIND_BROWSER_PROCESS_EXITED,
                    COREWEBVIEW2_PROCESS_FAILED_KIND_RENDER_PROCESS_EXITED,
                    ICoreWebView2Environment10,
                },
                ProcessFailedEventHandler,
            };
            use windows::core::Interface;
            use wry::WebViewExtWindows;
            // Do not load any content if the runtime silently fell back to a shared controller.
            view.environment()
                .cast::<ICoreWebView2Environment10>()
                .map_err(error)?;
            let terminated = events.clone();
            unsafe {
                let web = view.controller().CoreWebView2().map_err(error)?;
                proxy::install(&web)?;
                let parent = window.clone();
                web.add_ContainsFullScreenElementChanged(
                    &ContainsFullScreenElementChangedEventHandler::create(Box::new(move |_, _| {
                        fullscreen::changed(&parent);
                        Ok(())
                    })),
                    &mut 0,
                )
                .map_err(error)?;
                web.add_ProcessFailed(
                    &ProcessFailedEventHandler::create(Box::new(move |_, args| {
                        if let Some(args) = args {
                            let mut kind = COREWEBVIEW2_PROCESS_FAILED_KIND::default();
                            args.ProcessFailedKind(&mut kind)?;
                            if kind == COREWEBVIEW2_PROCESS_FAILED_KIND_RENDER_PROCESS_EXITED
                                || kind == COREWEBVIEW2_PROCESS_FAILED_KIND_BROWSER_PROCESS_EXITED
                            {
                                terminated.borrow_mut().crashed = true;
                            }
                        }
                        Ok(())
                    })),
                    &mut 0,
                )
                .map_err(error)?;
            }
        }
        #[cfg(windows)]
        if user_agent.is_none() {
            headers::configure(&view, mobile).map_err(error)?;
        }
        #[cfg(target_os = "linux")]
        if user_agent.is_none() {
            headers::configure(&view, mobile);
        }
        #[cfg(target_os = "macos")]
        headers::configure(&view, mobile);
        // Only the general browser uses the engine's desktop context menu.
        // Site workspaces retain their existing handling of page targets.
        if site_hosts.is_some() {
            menu::attach(&view, &events)?;
        }
        #[cfg(target_os = "linux")]
        search.attach(&view);
        let view = Rc::new(view);
        filtering.bind(&view, accept_language.as_deref())?;
        certificates::attach(&view, &certificate)?;
        Ok(Tab {
            certificate,
            #[cfg(target_os = "linux")]
            exchanges: input::Exchanges::attach(&view),
            accept_language,
            #[cfg(target_os = "macos")]
            user_agent,
            view,
            auth_probe: None,
            site_hosts,
            profile: profile.id.clone(),
            events,
            suspended: std::cell::Cell::new(false),
            inline_playback: std::cell::Cell::new(false),
            menu_clipped: std::cell::Cell::new(false),
            search,
        })
    }

    fn tab(&self, id: &str) -> Result<&Tab, String> {
        self.tabs
            .get(id)
            .ok_or_else(|| "No such web viewport".into())
    }

    fn read(&mut self, window: &WebviewWindow, id: &str) -> Reply {
        let tab = self.tab(id)?;
        let mut reply = tab.snapshot()?;
        if self.visible.as_deref() != Some(id) || self.covered {
            return Ok(reply);
        }
        if let Some(active) = tab.fullscreen() {
            reply["nativeFullscreen"] = json!(active);
            if active && self.fullscreen.is_none() {
                self.fullscreen = Some(fullscreen::WindowLease::enter(window)?);
                #[cfg(not(target_os = "macos"))]
                self.present(window, Some(id.to_owned()), None, false)?;
            } else if !active {
                self.fullscreen = None;
            }
        }
        Ok(reply)
    }

    fn present(
        &mut self,
        window: &WebviewWindow,
        id: Option<String>,
        bounds: Option<Bounds>,
        occluded: bool,
    ) -> Reply {
        if let Some(old) = &self.visible
            && id.as_ref() != Some(old)
        {
            self.tab(old)?.hide(true)?;
            self.detach_viewport();
        }
        if let Some(id) = id {
            #[cfg(target_os = "macos")]
            if let Some(manager) = self.extensions.get(&self.tab(&id)?.profile) {
                manager.view(&self.tab(&id)?.view, extensions::ViewChange::Activate);
            }
            if occluded {
                self.tab(&id)?.hide(false)?;
                self.detach_viewport();
                self.visible = Some(id);
                self.covered = true;
                // focus_parent() targets the platform container. The sibling panel owns the
                // dialog, keyboard shortcuts and accessibility focus while the page is covered.
                let _ = AsRef::<tauri::Webview>::as_ref(window).set_focus();
                return Ok(Value::Null);
            }
            self.covered = false;
            let screen = window.inner_size().map_err(error)?;
            if self.fullscreen.is_some() && self.tab(&id)?.fullscreen() == Some(true) {
                // AppKit owns both hierarchy and geometry during the fullscreen transition.
                if cfg!(target_os = "macos") {
                    return Ok(Value::Null);
                }
                let tab = self.tab(&id)?;
                #[cfg(target_os = "linux")]
                if let Some(layer) = &self.layer {
                    use gtk::prelude::*;
                    layer.set_margin_start(0);
                    layer.set_margin_top(0);
                }
                if screen.width > 0 && screen.height > 0 {
                    tab.view
                        .set_bounds(wry::Rect {
                            position: wry::dpi::PhysicalPosition::new(0, 0).into(),
                            size: wry::dpi::PhysicalSize::new(screen.width, screen.height).into(),
                        })
                        .map_err(error)?;
                }
                return Ok(Value::Null);
            }
            let bounds = bounds.ok_or("Missing viewport bounds")?;
            #[cfg(target_os = "linux")]
            let bounds = {
                use gtk::prelude::*;
                let scale = self
                    .layer
                    .as_ref()
                    .ok_or("Missing GTK layer")?
                    .scale_factor()
                    .max(1) as f64;
                let measured = bounds.scale.unwrap_or(scale);
                if !measured.is_finite() || measured <= 0.0 {
                    return Err("Invalid viewport scale".into());
                }
                // GTK uses integral device scales. Round shared edges in logical CSS pixels first.
                let map = |n: u32| ((f64::from(n) / measured).round() * scale) as u32;
                let x = map(bounds.x);
                let y = map(bounds.y);
                Bounds {
                    x,
                    y,
                    width: map(bounds.x.saturating_add(bounds.width)).saturating_sub(x),
                    height: map(bounds.y.saturating_add(bounds.height)).saturating_sub(y),
                    scale: None,
                }
            };
            // Minimized Win32 windows report an empty client rect. Retain the
            // measured layout until the first resize after restoration.
            let minimized = cfg!(windows) && (screen.width == 0 || screen.height == 0);
            if (!minimized && (bounds.x >= screen.width || bounds.y >= screen.height))
                || bounds.width == 0
                || bounds.height == 0
            {
                return Err("Invalid viewport bounds".into());
            }
            let tab = self.tab(&id)?;
            // GtkOverlay creates an input window even where the overlay is
            // transparent. Constrain that window to the child, leaving all
            // host controls directly reachable by pointer and touch.
            #[cfg(target_os = "linux")]
            let position = {
                use gtk::prelude::*;
                let layer = self.layer.as_ref().ok_or("Missing GTK layer")?;
                let scale = layer.scale_factor().max(1);
                layer.set_margin_start(bounds.x as i32 / scale);
                layer.set_margin_top(bounds.y as i32 / scale);
                layer.show();
                wry::dpi::PhysicalPosition::new(0, 0)
            };
            #[cfg(not(target_os = "linux"))]
            let position = wry::dpi::PhysicalPosition::new(bounds.x as i32, bounds.y as i32);
            let rect = wry::Rect {
                position: position.into(),
                size: if minimized {
                    wry::dpi::PhysicalSize::new(bounds.width, bounds.height)
                } else {
                    wry::dpi::PhysicalSize::new(
                        bounds.width.min(screen.width - bounds.x),
                        bounds.height.min(screen.height - bounds.y),
                    )
                }
                .into(),
            };
            tab.view.set_bounds(rect).map_err(error)?;
            tab.view.set_visible(true).map_err(error)?;
            tab.suspend(tab.inline_playback.get())?;
            self.visible = Some(id);
        }
        Ok(Value::Null)
    }

    fn discard(&mut self, id: &str) {
        if let Some(items) = self.transfers.remove(id) {
            items.retire();
        }
        #[cfg(target_os = "macos")]
        self.extensions.remove(id);
        self.rules.remove(id);
        self.filters.forget(id);
        if self
            .maintenance
            .as_ref()
            .is_some_and(|tab| tab.profile == id)
        {
            self.maintenance = None;
        }
        self.tabs.retain(|_, t| t.profile != id);
        self.partitions.remove(id);
        if self
            .visible
            .as_ref()
            .is_some_and(|id| !self.tabs.contains_key(id))
        {
            self.detach_viewport();
        }
    }

    fn perform(
        &mut self,
        window: &WebviewWindow,
        request: Request,
        tx: data::Sender,
        prepared: Option<filters::Prepared>,
    ) -> Reply {
        use Request::*;
        match request {
            Capabilities => {
                let inline =
                    crate::with_player(|state| Ok(state.player.surface().supports_inline()))
                        .unwrap_or(false);
                #[cfg(target_os = "macos")]
                let extensions = extensions::available();
                #[cfg(not(target_os = "macos"))]
                let extensions = false;
                return Ok(
                    json!({"downloadTargets": downloads::target_support(), "privateProfiles": true, "namedProfiles": named_stores(), "documentScripts": true, "dataRemoval": named_stores().then(data::capabilities), "webExtensions": extensions,
                        "hardwareAcceleration": cfg!(target_os = "linux"), "inlineVideo": inline, "menuClip": true, "downloadFolder": true,
                        "pageTools": ["print", "screenshot", "devtools"], "privateWindows": true, "privateWindow": tools::private_window(),
                        "privateWorkspace": tools::private_workspace()}),
                );
            }
            PrivateWindow => {
                if self.tabs.values().any(|tab| tab.site_hosts.is_some()) {
                    return Err("Browser unavailable".into());
                }
                let scope = self.scope.as_deref().ok_or("Browser unavailable")?;
                tools::open_private_window(scope)?;
            }
            ClosePrivateWindow => {
                if !tools::private_window() {
                    return Err("Not a private window".into());
                }
                self.reset();
                window.close().map_err(error)?;
            }
            PageTool { tab_id, url, tool } => {
                if self.visible.as_ref() != Some(&tab_id) || self.covered {
                    return Err("Page no longer visible".into());
                }
                let tab = self.tab(&tab_id)?;
                if tab.site_hosts.is_some()
                    || tab.events.borrow().crashed
                    || tab.certificate.snapshot().is_some()
                    || tab.view.url().ok().and_then(|u| permitted_url(&u)) != permitted_url(&url)
                    || permitted_url(&url).is_none()
                {
                    return Err("Page changed".into());
                }
                tools::perform(&tab.view, tool, tx)?;
            }
            #[cfg(target_os = "macos")]
            Extensions {
                profile,
                kind,
                id,
                tab_id,
                extension_labels,
            } => {
                let key = self.profile_key(&profile)?;
                if profile.ephemeral
                    || self
                        .partitions
                        .get(&profile.id)
                        .is_some_and(|p| p.ephemeral)
                {
                    return Err("Private extensions unavailable".into());
                }
                if !self.extensions.contains_key(&profile.id) {
                    self.extensions
                        .insert(profile.id.clone(), extensions::Manager::new(&key)?);
                }
                let tab = if kind == "perform" {
                    let tab = self.tab(tab_id.as_deref().ok_or("Missing extension tab")?)?;
                    if tab.profile != profile.id
                        || tab.site_hosts.is_some()
                        || tab.events.borrow().crashed
                    {
                        return Err("Extension tab changed".into());
                    }
                    Some(tab.view.as_ref())
                } else {
                    None
                };
                self.extensions[&profile.id].request(
                    window,
                    tab,
                    kind,
                    id,
                    extension_labels,
                    tx,
                )?;
            }
            WebDataSites { profile } => self.manage_data(window, profile, None, tx)?,
            SetFilterRules { .. } => {
                self.scope.as_ref().ok_or("No active web stage")?;
                self.filters
                    .install(window, prepared.ok_or("Missing compiled filters")?, tx)?;
            }
            SetFilterExceptions { profile_id, hosts } => {
                self.key(&profile_id)?;
                self.filters.exceptions(profile_id, hosts)?;
            }
            SetSitePermissions {
                profile,
                permissions,
            } => {
                self.profile_key(&profile)?;
                self.rules
                    .entry(profile.id)
                    .or_default()
                    .replace(permissions)?;
            }
            ClearWebData { profile, selection } => {
                self.manage_data(window, profile, Some(selection), tx)?
            }
            Begin { scope } => {
                if scope.is_empty() || scope.len() > 512 || scope.contains('\0') {
                    return Err("Invalid scope".into());
                }
                if let Some(owner) = tools::private_workspace()
                    && scope.strip_suffix("::default") != Some(owner.as_str())
                {
                    return Err("Private workspace mismatch".into());
                }
                self.reset();
                self.scope = Some(scope);
                self.private_stage = tools::private_window().then(uuid::Uuid::new_v4);
            }
            Open {
                profile,
                tab_id,
                url,
                initialization,
                accept_language,
                site_hosts,
                content_mode,
                user_agent,
                hardware_acceleration,
                auth_probe,
            } => {
                let url = permitted_url(&url).ok_or("Enter an HTTP or HTTPS address")?;
                if !key_valid(&tab_id) || self.tabs.contains_key(&tab_id) {
                    return Err("Invalid viewport".into());
                }
                if !within_site(&url, site_hosts.as_deref()) {
                    return Err("Address outside workspace".into());
                }
                if auth_probe
                    .as_ref()
                    .is_some_and(|p| !p.allowed(site_hosts.as_deref()))
                {
                    return Err("Invalid site authentication policy".into());
                }
                let mobile = match content_mode.as_deref() {
                    Some("mobile") => true,
                    Some("auto" | "desktop") | None => false,
                    Some("hybrid-watch") if site_hosts.is_some() => false,
                    _ => return Err("Unsupported content mode".into()),
                };
                let mut tab = self.build_with_script(
                    window,
                    &profile,
                    initialization,
                    site_hosts,
                    mobile,
                    accept_language,
                    user_agent,
                )?;
                if hardware_acceleration == Some(false) {
                    #[cfg(target_os = "linux")]
                    {
                        use webkit2gtk::{HardwareAccelerationPolicy, SettingsExt, WebViewExt};
                        use wry::WebViewExtUnix;
                        let settings = tab
                            .view
                            .webview()
                            .settings()
                            .ok_or("Missing WebKit settings")?;
                        settings
                            .set_hardware_acceleration_policy(HardwareAccelerationPolicy::Never);
                    }
                    #[cfg(not(target_os = "linux"))]
                    return Err("Web acceleration policy unavailable".into());
                }
                tab.auth_probe = auth_probe;
                if tab.site_hosts.is_none() {
                    shortcuts::attach(&tab.view, window, &tab_id)?;
                }
                tab.events.borrow_mut().tab_id = tab_id.clone();
                tab.suspend(true)?;
                tab.events.borrow_mut().requested_url = url.clone();
                tab.events.borrow_mut().loading = true;
                tab.load(&url)?;
                #[cfg(target_os = "macos")]
                if let Some(manager) = self.extensions.get(&profile.id) {
                    manager.view(&tab.view, extensions::ViewChange::Attach);
                }
                self.tabs.insert(tab_id, tab);
            }
            Present {
                tab_id,
                bounds,
                occluded,
                pause_media,
            } => return self.present(window, tab_id.filter(|_| !pause_media), bounds, occluded),
            Read { tab_id } => return self.read(window, &tab_id),
            InlineVideo { tab_id, bounds } => inline::present(self, &tab_id, bounds)?,
            MenuClip { tab_id, bounds } => {
                if self.visible.as_ref() != Some(&tab_id) || self.covered {
                    return Err("Not the visible tab".into());
                }
                let tab = self.tab(&tab_id)?;
                tab.menu_clip(bounds)?;
                if bounds.is_some() {
                    let _ = AsRef::<tauri::Webview>::as_ref(window).set_focus();
                }
            }
            CertificateDecision { tab_id, id, allow } => {
                let tab = self.tab(&tab_id)?;
                tab.certificate.answer(&id, allow)?;
                if !allow {
                    tab.events.borrow_mut().loading = false;
                }
            }
            ExitFullscreen { tab_id } => {
                if self.visible.as_ref() == Some(&tab_id) && !self.covered {
                    self.tab(&tab_id)?.exit_fullscreen()?;
                }
            }
            Authentication { tab_id } => {
                let tab = self.tab(&tab_id)?;
                if tab.events.borrow().crashed {
                    return Err("Closed viewport".into());
                }
                let probe = tab.auth_probe.clone().ok_or("Missing site policy")?;
                data::authentication(&tab.view, probe, tx)?;
            }
            ScriptExchange { tab_id, text } => {
                let tab = self.tab(&tab_id)?;
                if tab.events.borrow().crashed || text.len() > 512 * 1024 {
                    return Err("Unavailable script channel".into());
                }
                #[cfg(target_os = "linux")]
                tab.exchanges.submit(text, tx)?;
                #[cfg(not(target_os = "linux"))]
                evaluate_exchange(&tab.view, &text, tx)?;
            }
            Navigate { tab_id, url } => {
                let url = permitted_url(&url).ok_or("Enter an HTTP or HTTPS address")?;
                let tab = self.tab(&tab_id)?;
                if !within_site(&url, tab.site_hosts.as_deref()) {
                    return Err("Address outside workspace".into());
                }
                tab.load(&url)?;
                tab.events.borrow_mut().requested_url = url;
            }
            Back { tab_id } => self.tab(&tab_id)?.view.go_back().map_err(error)?,
            Forward { tab_id } => self.tab(&tab_id)?.view.go_forward().map_err(error)?,
            Reload { tab_id } => self.tab(&tab_id)?.view.reload().map_err(error)?,
            Stop { tab_id } => {
                let tab = self.tab(&tab_id)?;
                tab.certificate.cancel();
                tab.view.evaluate_script("window.stop()").map_err(error)?;
                tab.events.borrow_mut().loading = false;
            }
            Find {
                tab_id,
                text,
                backwards,
            } => {
                let tab = self.tab(&tab_id)?;
                tab.search.run(&tab.view, text, backwards)?;
            }
            ClearMatches { tab_id } => {
                let tab = self.tab(&tab_id)?;
                tab.search.clear(&tab.view)?;
            }
            Close { tab_id } => {
                #[cfg(target_os = "macos")]
                if let Some(tab) = self.tabs.get(&tab_id)
                    && let Some(manager) = self.extensions.get(&tab.profile)
                {
                    manager.view(&tab.view, extensions::ViewChange::Detach);
                }
                self.tabs.remove(&tab_id);
                if self.visible.as_ref() == Some(&tab_id) {
                    self.detach_viewport();
                }
            }
            Hibernate { profile_id } => {
                #[cfg(target_os = "macos")]
                self.extensions.retain(|id, _| id == &profile_id);
                self.maintenance = None;
                self.tabs.retain(|_, tab| tab.profile == profile_id);
                self.partitions
                    .retain(|id, p| id == &profile_id || p.ephemeral);
                if self
                    .visible
                    .as_ref()
                    .is_some_and(|id| !self.tabs.contains_key(id))
                {
                    self.detach_viewport();
                }
            }
            DeleteProfile { profile_id } => {
                if profile_id == "default" {
                    return Err("The default partition cannot be deleted".into());
                }
                let key = self.key(&profile_id)?;
                #[cfg(windows)]
                {
                    use webview2_com::Microsoft::Web::WebView2::Win32::{
                        ICoreWebView2_13, ICoreWebView2Profile8,
                    };
                    use windows::core::Interface;
                    use wry::WebViewExtWindows;
                    let private = self.private_stage.is_some()
                        || self
                            .partitions
                            .get(&profile_id)
                            .is_some_and(|p| p.ephemeral);
                    let tab = self.build(
                        window,
                        &Profile {
                            id: profile_id.clone(),
                            ephemeral: private,
                        },
                    )?;
                    unsafe {
                        let web = tab
                            .view
                            .controller()
                            .CoreWebView2()
                            .map_err(error)?
                            .cast::<ICoreWebView2_13>()
                            .map_err(error)?;
                        if let Some(items) = self.transfers.get(&profile_id) {
                            items.retire();
                        }
                        web.Profile()
                            .map_err(error)?
                            .cast::<ICoreWebView2Profile8>()
                            .map_err(error)?
                            .Delete()
                            .map_err(error)?;
                    }
                }
                self.discard(&profile_id);
                #[cfg(not(windows))]
                {
                    let path = profile_dir(window, &key)?;
                    if path.try_exists().map_err(error)? {
                        std::fs::remove_dir_all(path).map_err(error)?;
                    }
                }
                #[cfg(windows)]
                let _ = key;
            }
            DownloadTarget { tab_id, url, page } => {
                let tab = self.tab(&tab_id)?;
                if self.visible.as_ref() != Some(&tab_id) {
                    return Err("The selected tab has changed".into());
                }
                let root = downloads::directory(window, &self.key(&tab.profile)?)?;
                let rules = self.rules.get(&tab.profile).ok_or("Profile closed")?;
                self.transfers
                    .get(&tab.profile)
                    .ok_or("Profile closed")?
                    .download_target(tab, &root, rules, &page, &url)?;
            }
            ReadBookRange {
                profile_id,
                id,
                file_name,
                expected_bytes,
                revision,
                offset,
                length,
            } => {
                if self.visible.is_some() {
                    return Err("Suspend the web page before reading".into());
                }
                let root = downloads::directory(window, &self.key(&profile_id)?)?;
                return downloads::read_book(
                    &root,
                    &id,
                    &file_name,
                    expected_bytes,
                    &revision,
                    offset,
                    length,
                );
            }
            DownloadFiles { profile_id, ids } => {
                let root = downloads::directory(window, &self.key(&profile_id)?)?;
                return downloads::files(&root, ids);
            }
            Downloads { profile_id } => {
                self.key(&profile_id)?;
                return match self.transfers.get(&profile_id) {
                    Some(items) => items.list(),
                    None => Ok(json!([])),
                };
            }
            ForgetDownload { profile_id, id } => {
                if let Some(items) = self.transfers.get(&profile_id) {
                    items.forget(&id)?;
                }
            }
            DeleteDownload {
                profile_id,
                id,
                revision,
            } => {
                let root = downloads::directory(window, &self.key(&profile_id)?)?;
                let file = downloads::selected(&root, &id, &revision, false)?;
                std::fs::remove_file(file).map_err(error)?;
                let _ = std::fs::remove_dir(root.join(&id));
                if let Some(items) = self.transfers.get(&profile_id) {
                    items.forget(&id)?;
                }
            }
            OpenDownloadFolder { profile_id, id } => {
                let root = downloads::directory(window, &self.key(&profile_id)?)?;
                tools::open_folder(&downloads::folder(&root, &id)?)?;
            }
            PlayDownload {
                profile_id,
                id,
                revision,
            } => {
                let root = downloads::directory(window, &self.key(&profile_id)?)?;
                let file = downloads::selected(&root, &id, &revision, true)?;
                self.present(window, None, None, false)?;
                super::open(&file)?;
            }
            Shutdown => self.reset(),
        }
        Ok(Value::Null)
    }
}

// Constructing a WebView2 controller pumps the message loop. Schedule after the
// invoking IPC callback has returned, and reject reentrancy without panicking.
#[tauri::command]
pub(super) async fn web_engine(window: WebviewWindow, request: Request) -> Reply {
    if window.label() != "player" {
        return Err("Web stage unavailable".into());
    }
    let mut request = request;
    if matches!(&request, Request::Begin { .. } | Request::Shutdown) {
        super::script_http::reset(window.as_ref()).await;
    }
    let prepared = if let Request::SetFilterRules { text } = &mut request {
        let source = std::mem::take(text);
        Some(
            tauri::async_runtime::spawn_blocking(move || filters::prepare(source))
                .await
                .map_err(error)??,
        )
    } else {
        None
    };
    let (tx, mut rx) = tauri::async_runtime::channel(1);
    let parent = window.clone();
    window
        .run_on_main_thread(move || {
            ENGINE.with(|state| {
                #[cfg(target_os = "linux")]
                if WINDOW_CLOSED.get() {
                    let _ = tx.try_send(Err("Web stage closed".into()));
                    return;
                }
                let Ok(mut backend) = state.try_borrow_mut() else {
                    let _ = tx.try_send(Err("Web stage is busy".into()));
                    return;
                };
                #[cfg(target_os = "macos")]
                let removing = match &request {
                    Request::DeleteProfile { profile_id }
                        if named_stores()
                            && !backend
                                .partitions
                                .get(profile_id)
                                .is_some_and(|p| p.ephemeral) =>
                    {
                        backend
                            .key(profile_id)
                            .ok()
                            .map(|k| md5::compute(k.as_bytes()).0)
                    }
                    _ => None,
                };
                let deferred = matches!(
                    request,
                    Request::WebDataSites { .. }
                        | Request::PageTool { .. }
                        | Request::Authentication { .. }
                        | Request::ScriptExchange { .. }
                        | Request::ClearWebData { .. }
                        | Request::SetFilterRules { .. }
                );
                #[cfg(target_os = "macos")]
                let deferred = deferred || matches!(&request, Request::Extensions { .. });
                let reply = backend.perform(&parent, request, tx.clone(), prepared);
                #[cfg(target_os = "linux")]
                if WINDOW_CLOSED.get() {
                    drop(backend);
                    release_window();
                    let _ = tx.try_send(Err("Web stage closed".into()));
                    return;
                }
                if deferred && reply.is_ok() {
                    return;
                }
                #[cfg(target_os = "macos")]
                if reply.is_ok()
                    && let Some(uuid) = removing
                {
                    extensions::erase(uuid, tx);
                    return;
                }
                let _ = tx.try_send(reply);
            })
        })
        .map_err(error)?;
    rx.recv().await.ok_or("Web stage closed")?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn private_processes_cannot_resolve_persistent_partitions_or_each_others_paths() {
        let mut engine = SystemWebViewBackend {
            scope: Some("independent-browser::default".into()),
            ..Default::default()
        };
        let mut profile = Profile {
            id: "a".repeat(32),
            ephemeral: false,
        };
        let persistent = engine.profile_key(&profile).unwrap();
        assert!(engine.key("default").is_ok());
        engine.private_stage = Some(uuid::Uuid::new_v4());
        assert!(engine.profile_key(&profile).is_err());
        assert!(engine.key("default").is_err());
        profile.ephemeral = true;
        let private = engine.profile_key(&profile).unwrap();
        assert_ne!(persistent, private);
        assert_eq!(private, engine.key(&profile.id).unwrap());
        engine.private_stage = Some(uuid::Uuid::new_v4());
        assert_ne!(private, engine.profile_key(&profile).unwrap());
        engine.reset();
        assert!(engine.key(&profile.id).is_err());
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn window_teardown_retires_the_stage_even_during_a_nested_dispatch() {
        std::thread::spawn(|| {
            ENGINE.with(|state| {
                let mut backend = state.borrow_mut();
                backend.scope = Some("closing".into());
                release_window();
                assert!(WINDOW_CLOSED.get());
                drop(backend);
                release_window();
                release_window();
                assert!(state.borrow().scope.is_none());
            });
        })
        .join()
        .unwrap();
    }

    #[test]
    fn limits_site_views_to_their_declared_https_hosts() {
        let sites = vec!["*.example.org".to_owned(), "login.example.net".to_owned()];
        let allows = |s| within_site(s, Some(&sites));
        assert!(allows("https://example.org/"));
        assert!(allows("https://watch.example.org/"));
        assert!(allows("https://login.example.net/"));
        assert!(!allows("https://other.example.net/"));
        assert!(!allows("https://notexample.org/"));
        assert!(!allows("http://example.org/"));
        assert!(!allows("https://example.org:9000/"));
        assert!(!allows("blob:https://example.org.other/uuid"));
    }
    #[test]
    fn site_restrictions_follow_the_exact_origin_and_reach_open_views() {
        let rules = SiteRules::default();
        let existing = rules.clone();
        let rule = |origin: &str| Permission {
            origin: origin.into(),
            popups: true,
            downloads: false,
        };
        rules.replace(vec![rule("https://media.example")]).unwrap();
        assert!(existing.allows("https://media.example/page", |r| r.popups));
        assert!(!existing.allows("blob:https://media.example/id", |r| r.downloads));
        assert!(!existing.allows("https://media.example:443/media", |r| r.downloads));
        for other in [
            "http://media.example",
            "https://media.example:444",
            "https://sub.media.example",
        ] {
            assert!(existing.allows(other, |r| r.downloads));
        }
        assert!(
            rules
                .replace(vec![rule("https://media.example/path")])
                .is_err()
        );
        assert!(!existing.allows("https://media.example", |r| r.downloads));
        rules.replace(vec![]).unwrap();
        assert!(existing.allows("https://media.example", |r| r.downloads));
    }

    #[test]
    fn restricts_top_level_navigation_and_popup_targets() {
        for url in [
            "file:///tmp/x",
            "javascript:void(0)",
            "http://IPC.LOCALHOST./a",
            "tauri://localhost",
            "https://tauri.localhost",
            "https://user:pass@example.org",
            "data:text/html,hi",
            "https://example.org\n/",
        ] {
            assert_eq!(permitted_url(url), None, "{url}");
        }
        assert_eq!(
            permitted_url("HTTPS://EXAMPLE.org").as_deref(),
            Some("https://example.org/")
        );
    }

    #[test]
    fn isolates_storage_and_rejects_paths_and_detached_scopes() {
        let mut engine = SystemWebViewBackend::default();
        assert!(engine.key("default").is_err());
        engine.scope = Some("one".into());
        assert!(engine.key("../default").is_err());
        let key = engine.key("default").unwrap();
        assert!(key_valid(&key));
        engine.scope = Some("two".into());
        assert_ne!(engine.key("default").unwrap(), key);
    }
}
