//! Each stage owns one filter engine. Views hold a weak reference back to their
//! renderer, so swapping a compiled list never keeps an old tab alive.
use super::{WebView, WebviewWindow, data::Sender, error, json};
use std::cell::{Cell, OnceCell, RefCell};
use std::collections::{HashMap, HashSet};
use std::rc::{Rc, Weak};
use tauri::Url;

#[cfg(windows)]
type Active = mediamanager_web_policy::Network;
#[cfg(not(windows))]
type Active = webkit::Compiled;

#[cfg(windows)]
pub(super) type Prepared = Option<Active>;
#[cfg(not(windows))]
pub(super) type Prepared = mediamanager_web_policy::ContentRules;

pub(super) fn prepare(text: String) -> Result<Prepared, String> {
    #[cfg(windows)]
    {
        Active::compile(text)
    }
    #[cfg(not(windows))]
    {
        mediamanager_web_policy::webkit(text)
    }
}

#[derive(Default)]
struct State {
    current: RefCell<Option<Active>>,
    exceptions: RefCell<HashMap<String, HashSet<String>>>,
    pages: RefCell<Vec<Weak<Page>>>,
    revision: Cell<u64>,
}

#[derive(Clone, Default)]
pub(super) struct Bank(Rc<State>);

impl Bank {
    pub(super) fn page(&self, profile: String) -> Rc<Page> {
        let page = Rc::new(Page {
            profile,
            bank: self.clone(),
            url: RefCell::default(),
            view: OnceCell::new(),
            applied: Cell::new(None),
        });
        let mut pages = self.0.pages.borrow_mut();
        pages.retain(|p| p.strong_count() > 0);
        pages.push(Rc::downgrade(&page));
        page
    }

    fn refresh(&self) {
        let pages: Vec<_> = self
            .0
            .pages
            .borrow()
            .iter()
            .filter_map(Weak::upgrade)
            .collect();
        for page in pages {
            page.apply(true);
        }
    }

    pub(super) fn forget(&self, profile: &str) {
        self.0.exceptions.borrow_mut().remove(profile);
    }

    pub(super) fn exceptions(&self, profile: String, hosts: Vec<String>) -> Result<(), String> {
        if hosts.iter().any(|h| {
            h.is_empty()
                || h.len() > 255
                || Url::parse(&format!("https://{h}/"))
                    .ok()
                    .is_none_or(|u| u.host_str() != Some(h.as_str()))
        }) {
            return Err("Invalid filter domain".into());
        }
        self.0
            .exceptions
            .borrow_mut()
            .insert(profile, hosts.into_iter().collect());
        self.refresh();
        Ok(())
    }

    pub(super) fn install(
        &self,
        window: &WebviewWindow,
        prepared: Prepared,
        tx: Sender,
    ) -> Result<(), String> {
        let revision = self.0.revision.get().wrapping_add(1);
        self.0.revision.set(revision);
        let owner = Rc::downgrade(&self.0);
        let done = move |result: Result<(Option<Active>, usize), String>| {
            let reply = result.and_then(|(active, count)| {
                let state = owner
                    .upgrade()
                    .filter(|s| s.revision.get() == revision)
                    .ok_or("Filter update superseded")?;
                *state.current.borrow_mut() = active;
                Self(state).refresh();
                Ok(json!({"ruleCount":count}))
            });
            let _ = tx.try_send(reply);
        };
        #[cfg(windows)]
        {
            let _ = window;
            let count = prepared.as_ref().map_or(0, |rules| rules.count);
            done(Ok((prepared, count)));
        }
        #[cfg(not(windows))]
        {
            if prepared.count == 0 {
                done(Ok((None, 0)));
            } else {
                webkit::compile(window, prepared, done)?;
            }
        }
        Ok(())
    }
}

pub(super) struct Page {
    profile: String,
    bank: Bank,
    url: RefCell<String>,
    view: OnceCell<Weak<WebView>>,
    applied: Cell<Option<bool>>,
}

impl Page {
    pub(super) fn bind(
        self: &Rc<Self>,
        view: &Rc<WebView>,
        _language: Option<&str>,
    ) -> Result<(), String> {
        self.view
            .set(Rc::downgrade(view))
            .map_err(|_| "Duplicate renderer")?;
        #[cfg(windows)]
        intercept(view, self.clone(), _language.map(str::to_owned))?;
        self.apply(false);
        Ok(())
    }

    pub(super) fn navigate(&self, url: &str, finished: bool) {
        if super::permitted_url(url).is_none() {
            return;
        }
        self.url.replace(url.to_string());
        self.apply(finished && cfg!(windows));
    }

    fn paused(&self) -> bool {
        let exceptions = self.bank.0.exceptions.borrow();
        exceptions.get(&self.profile).is_some_and(|domains| {
            Url::parse(&self.url.borrow())
                .ok()
                .is_some_and(|url| url.host_str().is_some_and(|h| domains.contains(h)))
        })
    }

    fn apply(&self, force: bool) {
        let Some(view) = self.view.get().and_then(Weak::upgrade) else {
            return;
        };
        let active = self.bank.0.current.borrow();
        let enabled = active.is_some() && !self.paused();
        let old = self.applied.replace(Some(enabled));
        if !force && old == Some(enabled) {
            return;
        }
        #[cfg(not(windows))]
        webkit::attach(&view, active.as_ref().filter(|_| enabled));
        #[cfg(windows)]
        if let Some(engine) = active.as_ref().filter(|_| enabled) {
            if let Ok(script) = engine.cosmetics(&self.url.borrow())
                && !script.is_empty()
            {
                let _ = view.evaluate_script(&script);
            }
        } else if old == Some(true) {
            let _ = view.evaluate_script(
                "document.querySelectorAll('style[data-mm-cosmetics]').forEach(n=>n.remove())",
            );
        }
    }
}

#[cfg(windows)]
fn intercept(view: &WebView, page: Rc<Page>, language: Option<String>) -> Result<(), String> {
    use webview2_com::{
        Microsoft::Web::WebView2::Win32::*, WebResourceRequestedEventHandler, take_pwstr,
    };
    use windows::core::{Interface, PWSTR, w};
    use wry::WebViewExtWindows;
    unsafe {
        let environment = view.environment();
        let web = view.controller().CoreWebView2().map_err(error)?;
        if let Ok(modern) = web.cast::<ICoreWebView2_22>() {
            modern
                .AddWebResourceRequestedFilterWithRequestSourceKinds(
                    w!("*"),
                    COREWEBVIEW2_WEB_RESOURCE_CONTEXT_ALL,
                    COREWEBVIEW2_WEB_RESOURCE_REQUEST_SOURCE_KINDS_ALL,
                )
                .map_err(error)?;
        } else {
            web.AddWebResourceRequestedFilter(w!("*"), COREWEBVIEW2_WEB_RESOURCE_CONTEXT_ALL)
                .map_err(error)?;
        }
        web.add_WebResourceRequested(
            &WebResourceRequestedEventHandler::create(Box::new(move |_, args| {
                let Some(args) = args else { return Ok(()) };
                let request = args.Request()?;
                // This policy is independent of subscriptions and per-site pauses.
                super::headers::minimize(&request, language.as_deref())?;
                let rules = page.bank.0.current.borrow();
                let Some(engine) = rules.as_ref() else {
                    return Ok(());
                };
                if page.applied.get() != Some(true) {
                    return Ok(());
                }
                let mut context = COREWEBVIEW2_WEB_RESOURCE_CONTEXT::default();
                args.ResourceContext(&mut context)?;
                let kind = match context {
                    COREWEBVIEW2_WEB_RESOURCE_CONTEXT_DOCUMENT => return Ok(()),
                    COREWEBVIEW2_WEB_RESOURCE_CONTEXT_IMAGE => "image",
                    COREWEBVIEW2_WEB_RESOURCE_CONTEXT_SCRIPT => "script",
                    COREWEBVIEW2_WEB_RESOURCE_CONTEXT_STYLESHEET => "stylesheet",
                    COREWEBVIEW2_WEB_RESOURCE_CONTEXT_FONT => "font",
                    COREWEBVIEW2_WEB_RESOURCE_CONTEXT_MEDIA => "media",
                    COREWEBVIEW2_WEB_RESOURCE_CONTEXT_WEBSOCKET => "websocket",
                    COREWEBVIEW2_WEB_RESOURCE_CONTEXT_PING => "ping",
                    COREWEBVIEW2_WEB_RESOURCE_CONTEXT_FETCH
                    | COREWEBVIEW2_WEB_RESOURCE_CONTEXT_XML_HTTP_REQUEST => "xmlhttprequest",
                    _ => "other",
                };
                let mut out = PWSTR::null();
                request.Uri(&mut out)?;
                let url = take_pwstr(out);
                let mut out = PWSTR::null();
                request.Method(&mut out)?;
                let method = take_pwstr(out);
                if engine.blocks(&url, &page.url.borrow(), kind, &method) {
                    let response = environment.CreateWebResourceResponse(
                        None,
                        403,
                        w!("Blocked"),
                        w!("Cache-Control: no-store"),
                    )?;
                    args.SetResponse(&response)?;
                }
                Ok(())
            })),
            &mut 0,
        )
        .map_err(error)
    }
}

#[cfg(not(windows))]
mod webkit {
    use super::*;
    use std::ffi::{CString, c_char, c_void};
    use std::ptr;

    pub(super) struct Compiled(*mut c_void);
    type Done = Box<dyn FnOnce(Result<(Option<Compiled>, usize), String>)>;
    struct Job {
        count: usize,
        done: Done,
    }

    #[cfg(target_os = "macos")]
    unsafe extern "C" {
        fn mm_compile_filters(
            source: *const c_char,
            context: *mut c_void,
            callback: extern "C" fn(*mut c_void, *mut c_void),
        );
        fn mm_apply_filters(view: *const c_void, rules: *mut c_void);
        fn mm_release_filters(rules: *mut c_void);
    }

    impl Drop for Compiled {
        fn drop(&mut self) {
            #[cfg(target_os = "macos")]
            unsafe {
                mm_release_filters(self.0);
            }
            #[cfg(target_os = "linux")]
            unsafe {
                webkit2gtk::ffi::webkit_user_content_filter_unref(self.0.cast());
            }
        }
    }

    pub(super) fn attach(view: &WebView, rules: Option<&Compiled>) {
        let filter = rules.map_or(ptr::null_mut(), |r| r.0);
        #[cfg(target_os = "macos")]
        {
            use wry::WebViewExtMacOS;
            let web = view.webview();
            unsafe {
                mm_apply_filters(ptr::from_ref(&*web).cast(), filter);
            }
        }
        #[cfg(target_os = "linux")]
        {
            use webkit2gtk::{UserContentManagerExt, WebViewExt, glib::object::ObjectType};
            use wry::WebViewExtUnix;
            if let Some(manager) = view.webview().user_content_manager() {
                manager.remove_all_filters();
                if !filter.is_null() {
                    unsafe {
                        webkit2gtk::ffi::webkit_user_content_manager_add_filter(
                            manager.as_ptr(),
                            filter.cast(),
                        );
                    }
                }
            }
        }
    }

    extern "C" fn finish(context: *mut c_void, rules: *mut c_void) {
        let job = unsafe { Box::from_raw(context.cast::<Job>()) };
        let result = if rules.is_null() {
            Err("WebKit rejected this filter subscription".into())
        } else {
            Ok((Some(Compiled(rules)), job.count))
        };
        (job.done)(result);
    }

    pub(super) fn compile(
        window: &WebviewWindow,
        input: Prepared,
        done: impl FnOnce(Result<(Option<Compiled>, usize), String>) + 'static,
    ) -> Result<(), String> {
        let job = Box::new(Job {
            count: input.count,
            done: Box::new(done),
        });
        #[cfg(target_os = "macos")]
        {
            let _ = window;
            let source = CString::new(input.json).map_err(error)?;
            unsafe {
                mm_compile_filters(source.as_ptr(), Box::into_raw(job).cast(), finish);
            }
        }
        #[cfg(target_os = "linux")]
        {
            use tauri::Manager;
            use webkit2gtk::{ffi, gio, glib};
            unsafe extern "C" fn complete(
                store: *mut glib::gobject_ffi::GObject,
                result: *mut gio::ffi::GAsyncResult,
                context: *mut c_void,
            ) {
                unsafe {
                    let filter = ffi::webkit_user_content_filter_store_save_finish(
                        store.cast(),
                        result,
                        ptr::null_mut(),
                    );
                    finish(context, filter.cast());
                }
            }
            let path = window
                .app_handle()
                .path()
                .app_cache_dir()
                .map_err(error)?
                .join("WebFilters");
            std::fs::create_dir_all(&path).map_err(error)?;
            let name = CString::new(path.as_os_str().as_encoded_bytes()).map_err(error)?;
            // Each compiled filter keeps a reference to its mapped bytes even
            // when the next subscription replaces the single on-disk entry.
            unsafe {
                let store = ffi::webkit_user_content_filter_store_new(name.as_ptr());
                if store.is_null() {
                    return Err("Could not open WebKit rule store".into());
                }
                let bytes = glib::ffi::g_bytes_new(input.json.as_ptr().cast(), input.json.len());
                ffi::webkit_user_content_filter_store_save(
                    store,
                    c"subscriptions".as_ptr(),
                    bytes,
                    ptr::null_mut(),
                    Some(complete),
                    Box::into_raw(job).cast(),
                );
                glib::ffi::g_bytes_unref(bytes);
                glib::gobject_ffi::g_object_unref(store.cast());
            }
        }
        Ok(())
    }
}
