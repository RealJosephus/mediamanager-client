//! Renderer find results belong to a document and a query. Discard completions from a previous search.
use super::{Value, WebView, error, json};
use std::sync::{Arc, Mutex};

#[derive(Default, Clone)]
pub(super) struct Search(Arc<Mutex<(u64, Value)>>);

impl Search {
    pub fn invalidate(&self) {
        let mut state = self.0.lock().unwrap();
        state.0 += 1;
        state.1 = Value::Null;
    }

    pub fn snapshot(&self, _view: &WebView) -> Value {
        let state = self.0.lock().unwrap().1.clone();
        #[cfg(windows)]
        if state["ready"] == true
            && let Ok(find) = controller(_view)
        {
            let (mut current, mut total) = (-1, 0);
            unsafe {
                if find.MatchCount(&mut total).is_ok() && total >= 0 {
                    let mut data =
                        json!({"query":state["query"], "found":total > 0, "total":total});
                    if find.ActiveMatchIndex(&mut current).is_ok() && (0..total).contains(&current)
                    {
                        data["current"] = json!(current + 1);
                    }
                    return data;
                }
            }
        }
        state
    }

    pub fn clear(&self, view: &WebView) -> Result<(), String> {
        self.invalidate();
        #[cfg(target_os = "linux")]
        {
            use webkit2gtk::{FindControllerExt, WebViewExt};
            use wry::WebViewExtUnix;
            if let Some(find) = view.webview().find_controller() {
                find.search_finish();
            }
        }
        #[cfg(windows)]
        if let Ok(find) = controller(view) {
            unsafe {
                find.Stop().map_err(error)?;
            }
        }
        view.evaluate_script("window.getSelection()?.removeAllRanges()")
            .map_err(error)
    }

    #[cfg(target_os = "linux")]
    pub fn attach(&self, view: &WebView) {
        use webkit2gtk::{FindControllerExt, WebViewExt};
        use wry::WebViewExtUnix;
        let Some(find) = view.webview().find_controller() else {
            return;
        };
        let success = self.clone();
        find.connect_found_text(move |find, count| {
            let Some(text) = find.search_text() else {
                return;
            };
            let mut state = success.0.lock().unwrap();
            if state.1["query"].as_str() == Some(text.as_str()) {
                state.1["found"] = json!(true);
                if count > 0 && count != u32::MAX {
                    state.1["total"] = json!(count);
                }
            }
        });
        let failure = self.clone();
        find.connect_failed_to_find_text(move |find| {
            let Some(text) = find.search_text() else {
                return;
            };
            let mut state = failure.0.lock().unwrap();
            if state.1["query"].as_str() == Some(text.as_str()) {
                state.1 = json!({"query":text.as_str(),"found":false,"total":0});
            }
        });
    }

    pub fn run(&self, view: &WebView, text: String, backwards: bool) -> Result<(), String> {
        if text.is_empty() || text.encode_utf16().count() > 4096 {
            return Err("Invalid search text".into());
        }
        let (revision, _same) = {
            let mut state = self.0.lock().unwrap();
            let same = state.1["query"] == text;
            if !same {
                state.0 += 1;
                state.1 = json!({"query":text});
            }
            (state.0, same)
        };
        #[cfg(target_os = "linux")]
        {
            use webkit2gtk::{FindControllerExt, FindOptions, WebViewExt};
            use wry::WebViewExtUnix;
            if let Some(find) = view.webview().find_controller() {
                if !_same {
                    let mut options = FindOptions::CASE_INSENSITIVE | FindOptions::WRAP_AROUND;
                    if backwards {
                        options |= FindOptions::BACKWARDS;
                    }
                    find.search(&text, options.bits(), u32::MAX - 1);
                } else if backwards {
                    find.search_previous();
                } else {
                    find.search_next();
                }
                return Ok(());
            }
        }
        #[cfg(windows)]
        if let Ok(find) = controller(view) {
            use webview2_com::{
                FindStartCompletedHandler,
                Microsoft::Web::WebView2::Win32::ICoreWebView2Environment15,
            };
            use windows::core::{HSTRING, Interface};
            use wry::WebViewExtWindows;
            unsafe {
                if _same {
                    return if backwards {
                        find.FindPrevious()
                    } else {
                        find.FindNext()
                    }
                    .map_err(error);
                }
                let options = view
                    .environment()
                    .cast::<ICoreWebView2Environment15>()
                    .map_err(error)?
                    .CreateFindOptions()
                    .map_err(error)?;
                options.SetFindTerm(&HSTRING::from(&text)).map_err(error)?;
                options.SetShouldHighlightAllMatches(true).map_err(error)?;
                options.SetSuppressDefaultFindDialog(true).map_err(error)?;
                let result = self.clone();
                let previous = find.clone();
                let done = FindStartCompletedHandler::create(Box::new(move |status| {
                    let mut state = result.0.lock().unwrap();
                    if state.0 == revision {
                        if status.is_ok() {
                            state.1["ready"] = json!(true);
                            drop(state);
                            if backwards {
                                previous.FindPrevious()?;
                            }
                        } else {
                            state.1 = Value::Null;
                        }
                    }
                    Ok(())
                }));
                return find.Start(&options, &done).map_err(error);
            }
        }
        // Older runtimes and AppKit only provide a boolean via the page search API.
        let query = serde_json::to_string(&text).map_err(error)?;
        let result = self.clone();
        view.evaluate_script_with_callback(
            &format!("typeof window.find==='function'?window.find({query},false,{backwards},true,false,true,false):null"),
            move |reply| {
                let mut state = result.0.lock().unwrap();
                if state.0 == revision && let Ok(found) = serde_json::from_str::<bool>(&reply) {
                    state.1["found"] = json!(found);
                }
            },
        ).map_err(error)
    }
}

#[cfg(windows)]
fn controller(
    view: &WebView,
) -> windows::core::Result<webview2_com::Microsoft::Web::WebView2::Win32::ICoreWebView2Find> {
    use webview2_com::Microsoft::Web::WebView2::Win32::ICoreWebView2_28;
    use windows::core::Interface;
    use wry::WebViewExtWindows;
    unsafe {
        view.controller()
            .CoreWebView2()?
            .cast::<ICoreWebView2_28>()?
            .Find()
    }
}
