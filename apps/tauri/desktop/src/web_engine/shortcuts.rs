//! Only native accelerators from an active browser view reach the app's toolbar.
//! No DOM listener, message handler or host API is installed in page content.
use super::{ENGINE, WebView, WebviewWindow, json};

struct Target {
    window: WebviewWindow,
    id: String,
}

fn reserved(key: &str, ctrl: bool, shift: bool, alt: bool) -> bool {
    if alt {
        // Never intercept AltGr input (Ctrl+Alt) or selection shortcuts.
        return !ctrl && !shift && matches!(key, "d" | "Home" | "ArrowLeft" | "ArrowRight");
    }
    match (ctrl, shift) {
        (false, _) if key == "F3" => true,
        (false, false) => matches!(key, "F5" | "F6" | "F12"),
        (false, true) => false,
        (true, false) => {
            matches!(
                key,
                "Tab"
                    | "PageUp"
                    | "PageDown"
                    | "d"
                    | "f"
                    | "g"
                    | "h"
                    | "j"
                    | "l"
                    | "p"
                    | "r"
                    | "t"
                    | "w"
                    | ","
            ) || matches!(key.as_bytes(), [b'1'..=b'9'])
        }
        (true, true) => matches!(
            key,
            "Tab" | "Delete" | "b" | "g" | "i" | "n" | "o" | "s" | "t" | "w"
        ),
    }
}

fn visible(id: &str) -> bool {
    ENGINE.with(|state| {
        state
            .try_borrow()
            .is_ok_and(|engine| !engine.covered && engine.visible.as_deref() == Some(id))
    })
}

impl Target {
    fn send(&self, key: &str, ctrl: bool, shift: bool, alt: bool, repeat: bool) -> bool {
        if !reserved(key, ctrl, shift, alt) || !visible(&self.id) {
            return false;
        }
        if repeat {
            return true;
        }
        let focus = matches!(key, "F3" | "F6" | "l" | "f" | "g" | "t" | "w" | ",")
            || alt && matches!(key, "d" | "Home");
        let detail = json!({
            "tabId": self.id, "key": key, "ctrlKey": ctrl, "shiftKey": shift, "altKey": alt
        });
        let window = self.window.clone();
        let id = self.id.clone();
        // WebView2 blocks synchronous browser calls inside AcceleratorKeyPressed.
        // Post to the UI loop and recheck ownership before touching focus.
        tauri::async_runtime::spawn(async move {
            let host = window.clone();
            let _ = window.run_on_main_thread(move || {
                if visible(&id) {
                    if focus {
                        let _ = AsRef::<tauri::Webview>::as_ref(&host).set_focus();
                    }
                    let _ = host.eval(format!("window.dispatchEvent(new CustomEvent('host-web-shortcut',{{detail:{detail}}}))"));
                }
            });
        });
        true
    }
}

pub(super) fn attach(view: &WebView, window: &WebviewWindow, id: &str) -> Result<(), String> {
    install(
        view,
        Target {
            window: window.clone(),
            id: id.into(),
        },
    )
}

#[cfg(windows)]
fn install(view: &WebView, target: Target) -> Result<(), String> {
    use webview2_com::{AcceleratorKeyPressedEventHandler, Microsoft::Web::WebView2::Win32::*};
    use windows_sys::Win32::UI::Input::KeyboardAndMouse::*;
    use wry::WebViewExtWindows;
    unsafe {
        view.controller()
            .add_AcceleratorKeyPressed(
                &AcceleratorKeyPressedEventHandler::create(Box::new(move |_, args| {
                    let Some(args) = args else { return Ok(()) };
                    let mut kind = COREWEBVIEW2_KEY_EVENT_KIND::default();
                    args.KeyEventKind(&mut kind)?;
                    let held = |key: u16| GetKeyState(i32::from(key)) < 0;
                    let alt = held(VK_MENU);
                    if !(kind == COREWEBVIEW2_KEY_EVENT_KIND_KEY_DOWN
                        || alt && kind == COREWEBVIEW2_KEY_EVENT_KIND_SYSTEM_KEY_DOWN)
                        || held(VK_LWIN)
                        || held(VK_RWIN)
                    {
                        return Ok(());
                    }
                    let mut code = 0;
                    args.VirtualKey(&mut code)?;
                    let ctrl = held(VK_CONTROL);
                    let mut buf = [0; 4];
                    let key: &str = match code as u16 {
                        VK_F3 => "F3",
                        VK_F5 => "F5",
                        VK_F6 => "F6",
                        VK_F12 => "F12",
                        VK_TAB => "Tab",
                        VK_PRIOR => "PageUp",
                        VK_NEXT => "PageDown",
                        VK_DELETE => "Delete",
                        VK_HOME => "Home",
                        VK_LEFT => "ArrowLeft",
                        VK_RIGHT => "ArrowRight",
                        VK_OEM_COMMA => ",",
                        VK_1..=VK_9 | VK_A..=VK_Z if ctrl || alt => (code as u8 as char)
                            .to_ascii_lowercase()
                            .encode_utf8(&mut buf),
                        _ => return Ok(()),
                    };
                    let mut status = COREWEBVIEW2_PHYSICAL_KEY_STATUS::default();
                    args.PhysicalKeyStatus(&mut status)?;
                    if target.send(key, ctrl, held(VK_SHIFT), alt, status.WasKeyDown.as_bool()) {
                        args.SetHandled(true)?;
                    }
                    Ok(())
                })),
                &mut 0,
            )
            .map_err(super::error)
    }
}

#[cfg(target_os = "linux")]
fn install(view: &WebView, target: Target) -> Result<(), String> {
    use gtk::{
        gdk::{ModifierType as M, keys::constants as K},
        glib::Propagation,
        prelude::WidgetExt,
    };
    use wry::WebViewExtUnix;
    view.webview().connect_key_press_event(move |_, event| {
        let flags = event.state();
        if flags.intersects(M::SUPER_MASK | M::META_MASK | M::MOD5_MASK) {
            return Propagation::Proceed;
        }
        let ctrl = flags.contains(M::CONTROL_MASK);
        let alt = flags.contains(M::MOD1_MASK);
        let mut buf = [0; 4];
        let key: &str = match event.keyval() {
            K::F3 => "F3",
            K::F5 => "F5",
            K::F6 => "F6",
            K::F12 => "F12",
            K::Tab | K::ISO_Left_Tab => "Tab",
            K::Page_Up => "PageUp",
            K::Page_Down => "PageDown",
            K::Delete => "Delete",
            K::Home => "Home",
            K::Left => "ArrowLeft",
            K::Right => "ArrowRight",
            key if ctrl || alt => key
                .to_lower()
                .to_unicode()
                .unwrap_or_default()
                .encode_utf8(&mut buf),
            _ => return Propagation::Proceed,
        };
        target
            .send(key, ctrl, flags.contains(M::SHIFT_MASK), alt, false)
            .into()
    });
    Ok(())
}

#[cfg(target_os = "macos")]
fn install(view: &WebView, target: Target) -> Result<(), String> {
    use std::ffi::{CStr, c_char, c_void};
    use wry::WebViewExtMacOS;
    unsafe extern "C" {
        fn mm_browser_shortcuts(
            view: *const c_void,
            context: *mut c_void,
            dispatch: extern "C" fn(*mut c_void, *const c_char, bool, bool, bool) -> bool,
            release: extern "C" fn(*mut c_void),
        );
    }
    extern "C" fn dispatch(
        context: *mut c_void,
        value: *const c_char,
        ctrl: bool,
        shift: bool,
        repeat: bool,
    ) -> bool {
        let target = unsafe { &*context.cast::<Target>() };
        unsafe { CStr::from_ptr(value) }
            .to_str()
            .is_ok_and(|key| target.send(key, ctrl, shift, false, repeat))
    }
    extern "C" fn release(context: *mut c_void) {
        unsafe { drop(Box::from_raw(context.cast::<Target>())) };
    }
    let web = view.webview();
    unsafe {
        mm_browser_shortcuts(
            std::ptr::from_ref(&*web).cast(),
            Box::into_raw(Box::new(target)).cast(),
            dispatch,
            release,
        );
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::reserved;
    #[test]
    fn only_toolbar_shortcuts_are_consumed() {
        for key in ["f", "l", "p", "t", "w", "Tab", "1", "9", ","] {
            assert!(reserved(key, true, false, false));
            assert!(!reserved(key, false, false, false));
        }
        for key in ["t", "s", "i", "Delete"] {
            assert!(reserved(key, true, true, false));
        }
        for key in ["d", "Home", "ArrowLeft", "ArrowRight"] {
            assert!(reserved(key, false, false, true));
            assert!(!reserved(key, false, true, true));
            assert!(!reserved(key, true, false, true));
        }
        for key in [
            "a",
            "c",
            "x",
            "v",
            "z",
            "Enter",
            "Backspace",
            "ArrowLeft",
            "0",
        ] {
            assert!(!reserved(key, true, false, false));
        }
        assert!(reserved("F12", false, false, false));
        assert!(reserved("F3", false, true, false));
        assert!(!reserved("F12", true, false, false));
        assert!(!reserved("Tab", false, false, true));
    }
}
