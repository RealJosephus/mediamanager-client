//! Browser content never receives an upstream address or secret. Only an
//! authentication challenge from the process-local gateway can use its token.
use mediamanager_outbound as outbound;
use tauri::Url;

fn gateway() -> Result<Url, String> {
    let url = Url::parse(outbound::bridge()?).map_err(|_| "Invalid browser gateway")?;
    if url.scheme() != "http"
        || url.host_str() != Some("127.0.0.1")
        || url.port().is_none()
        || url.username().is_empty()
        || url.password().is_none()
    {
        return Err("Invalid browser gateway".into());
    }
    Ok(url)
}

#[cfg(windows)]
pub(super) fn configuration() -> Result<wry::ProxyConfig, String> {
    let url = gateway()?;
    Ok(wry::ProxyConfig::Http(wry::ProxyEndpoint {
        host: "127.0.0.1".into(),
        port: url.port().ok_or("Missing gateway port")?.to_string(),
    }))
}

#[cfg(any(windows, test))]
fn challenge_matches(gateway: &Url, uri: &str, challenge: &str, realm: &str) -> bool {
    let Ok(url) = Url::parse(uri) else {
        return false;
    };
    let Some((scheme, parameter)) = challenge.trim().split_once(' ') else {
        return false;
    };
    url.origin() == gateway.origin()
        && url.username().is_empty()
        && url.password().is_none()
        && scheme.eq_ignore_ascii_case("Basic")
        && parameter.trim() == format!("realm=\"{realm}\"")
}

#[cfg(windows)]
pub(super) fn install(
    web: &webview2_com::Microsoft::Web::WebView2::Win32::ICoreWebView2,
) -> Result<(), String> {
    use webview2_com::{
        BasicAuthenticationRequestedEventHandler,
        Microsoft::Web::WebView2::Win32::ICoreWebView2_10, take_pwstr,
    };
    use windows::core::{HSTRING, Interface, PWSTR};

    let proxy = gateway()?;
    let realm = outbound::bridge_realm()?;
    let handler = BasicAuthenticationRequestedEventHandler::create(Box::new(move |_, args| {
        let Some(args) = args else {
            return Ok(());
        };
        unsafe {
            let mut value = PWSTR::null();
            args.Uri(&mut value)?;
            let url = take_pwstr(value);
            let mut value = PWSTR::null();
            args.Challenge(&mut value)?;
            if challenge_matches(&proxy, &url, &take_pwstr(value), realm) {
                let response = args.Response()?;
                response.SetUserName(&HSTRING::from(proxy.username()))?;
                response.SetPassword(&HSTRING::from(proxy.password().unwrap_or_default()))?;
            }
        }
        Ok(())
    }));
    unsafe {
        web.cast::<ICoreWebView2_10>()
            .map_err(super::error)?
            .add_BasicAuthenticationRequested(&handler, &mut 0)
            .map_err(super::error)
    }
}

#[cfg(target_os = "linux")]
fn route(manager: &webkit2gtk::WebsiteDataManager) -> Result<(), String> {
    use webkit2gtk::{NetworkProxyMode, NetworkProxySettings, WebsiteDataManagerExt};
    let policy = outbound::current();
    if policy.is_system() {
        manager.set_network_proxy_settings(NetworkProxyMode::Default, None);
    } else if policy.settings().mode == outbound::Mode::Direct {
        manager.set_network_proxy_settings(NetworkProxyMode::NoProxy, None);
    } else {
        let address = gateway()?.origin().ascii_serialization();
        let mut settings = NetworkProxySettings::new(Some(&address), &[]);
        manager.set_network_proxy_settings(NetworkProxyMode::Custom, Some(&mut settings));
    }
    Ok(())
}

#[cfg(target_os = "linux")]
pub(super) fn refresh(views: &[std::rc::Rc<wry::WebView>]) -> Result<(), String> {
    use webkit2gtk::WebViewExt;
    use wry::WebViewExtUnix;
    let mut seen = Vec::new();
    for view in views {
        let manager = view
            .webview()
            .website_data_manager()
            .ok_or("Browser profile unavailable")?;
        if !seen.contains(&manager) {
            route(&manager)?;
            seen.push(manager);
        }
    }
    Ok(())
}

#[cfg(target_os = "linux")]
pub(super) fn install(view: &wry::WebView) -> Result<(), String> {
    use webkit2gtk::{
        AuthenticationRequestExt, AuthenticationScheme, Credential, CredentialPersistence,
        WebViewExt, ffi,
        glib::translate::{ToGlibPtr, ToGlibPtrMut},
    };
    use wry::WebViewExtUnix;
    let browser = view.webview();
    let manager = browser
        .website_data_manager()
        .ok_or("Browser profile unavailable")?;
    route(&manager)?;
    browser.connect_authenticate(|_, request| {
        if !request.is_for_proxy()
            || request.scheme() != AuthenticationScheme::HttpBasic
            || request.host().as_deref() != Some("127.0.0.1")
            || outbound::current().is_system()
        {
            return false;
        }
        let (Ok(proxy), Ok(realm)) = (gateway(), outbound::bridge_realm()) else {
            return false;
        };
        if request.port() != u32::from(proxy.port().unwrap_or_default())
            || request.realm().as_deref() != Some(realm)
        {
            return false;
        }
        request.set_can_save_credentials(false);
        let mut credential = Credential::new(
            proxy.username(),
            proxy.password().unwrap_or_default(),
            CredentialPersistence::None,
        );
        // webkit2gtk 3.1 only binds set_proposed_credential in the safe API.
        // authenticate consumes neither argument and copies the credential.
        unsafe {
            ffi::webkit_authentication_request_authenticate(
                request.to_glib_none().0,
                credential.to_glib_none_mut().0,
            );
        }
        true
    });
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn only_a_challenge_from_the_expected_proxy_can_receive_the_session_token() {
        let url = Url::parse("http://session:token@127.0.0.1:12345").unwrap();
        let realm = "Session-1";
        let challenge = "Basic realm=\"Session-1\"";
        assert!(challenge_matches(
            &url,
            "http://127.0.0.1:12345/",
            challenge,
            realm
        ));
        for uri in [
            "http://127.0.0.1:12346",
            "https://127.0.0.1:12345",
            "http://127.0.0.1:12345@untrusted.test/",
            "http://user@127.0.0.1:12345",
            "http://127.0.0.10:12345",
            "file:///tmp",
        ] {
            assert!(!challenge_matches(&url, uri, challenge, realm));
        }
        for wrong in [
            "Basic realm=\"session-1\"",
            "Digest realm=\"Session-1\"",
            "Basic realm=\"Session-1x\"",
        ] {
            assert!(!challenge_matches(
                &url,
                "http://127.0.0.1:12345",
                wrong,
                realm
            ));
        }
    }
}
