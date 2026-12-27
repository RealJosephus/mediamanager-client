//! Resolve the platform's per-origin HTTP settings without passing a media URL.
use core_foundation::{
    array::{CFArray, CFArrayRef},
    base::{CFType, TCFType},
    dictionary::{CFDictionary, CFDictionaryRef},
    number::CFNumber,
    string::{CFString, CFStringRef},
    url::{CFURL, CFURLCreateWithString, CFURLRef},
};

#[link(name = "CFNetwork", kind = "framework")]
unsafe extern "C" {
    fn CFNetworkCopySystemProxySettings() -> CFDictionaryRef;
    fn CFNetworkCopyProxiesForURL(url: CFURLRef, settings: CFDictionaryRef) -> CFArrayRef;
    static kCFProxyTypeKey: CFStringRef;
    static kCFProxyTypeHTTP: CFStringRef;
    static kCFProxyTypeHTTPS: CFStringRef;
    static kCFProxyHostNameKey: CFStringRef;
    static kCFProxyPortNumberKey: CFStringRef;
}

pub(super) fn system_proxy(origin: &str) -> Option<String> {
    let source = CFString::new(origin);
    // SAFETY: Create/Copy results are checked before adopting ownership.
    // CFNetwork's keys and proxy type constants are borrowed globals.
    unsafe {
        let url = CFURLCreateWithString(
            std::ptr::null(),
            source.as_concrete_TypeRef(),
            std::ptr::null(),
        );
        if url.is_null() {
            return None;
        }
        let url = CFURL::wrap_under_create_rule(url);
        let settings = CFNetworkCopySystemProxySettings();
        if settings.is_null() {
            return None;
        }
        let settings = CFDictionary::<CFString, CFType>::wrap_under_create_rule(settings);
        let proxies =
            CFNetworkCopyProxiesForURL(url.as_concrete_TypeRef(), settings.as_concrete_TypeRef());
        if proxies.is_null() {
            return None;
        }
        let proxies = CFArray::<CFDictionary<CFString, CFType>>::wrap_under_create_rule(proxies);
        let proxy = proxies.get(0)?;
        let key = |value| CFString::wrap_under_get_rule(value);
        let kind = proxy.find(&key(kCFProxyTypeKey))?.downcast::<CFString>()?;
        if kind != key(kCFProxyTypeHTTP) && kind != key(kCFProxyTypeHTTPS) {
            return None;
        }
        let host = proxy
            .find(&key(kCFProxyHostNameKey))?
            .downcast::<CFString>()?
            .to_string();
        let port = proxy
            .find(&key(kCFProxyPortNumberKey))?
            .downcast::<CFNumber>()?
            .to_i32()?;
        let host = if host.contains(':') && !host.starts_with('[') {
            format!("[{host}]")
        } else {
            host
        };
        Some(format!("http://{host}:{port}"))
    }
}
