use mediamanager_plugin_policy::authorize;
use url::Url;

#[test]
fn headers_are_bound_to_installed_packages() {
    let base = Url::parse("https://server.example/video/").unwrap();
    let service = base.join("items").unwrap();
    let first = authorize("source-mediamanager", &base, &service).unwrap();
    let second = authorize("source-emby", &base, &service).unwrap();
    assert!(
        first
            .response_headers()
            .any(|name| name == "x-stream-strip-mode")
    );
    assert!(
        !second
            .response_headers()
            .any(|name| name == "x-stream-strip-mode")
    );
    assert!(!first.allows_request("x-emby-token"));
    assert!(second.allows_request("x-emby-token"));
    assert!(second.allows_request("if-match"));
    assert!(!second.allows_request("user-agent"));
    assert!(first.api_user_agent().is_none());
    let third = authorize("source-jellyfin", &base, &service).unwrap();
    for policy in [second, third] {
        let agent = policy.api_user_agent().unwrap();
        assert!(agent.contains("; wv)") && agent.contains("Mobile Safari/"));
        assert!(!agent.contains("Media3"));
        assert!(!policy.allows_request("user-agent"));
    }
    assert!(authorize("unknown", &base, &service).is_none());
    let connect = Url::parse("https://connect.emby.media/service/pin").unwrap();
    assert!(authorize("source-mediamanager", &base, &connect).is_none());
    assert!(
        authorize("source-emby", &base, &connect)
            .unwrap()
            .allows_request("x-application")
    );
    let api = Url::parse("https://api.dandanplay.net/api/v2/match").unwrap();
    let signed = authorize("danmaku-dandanplay", &base, &api).unwrap();
    for header in ["x-appid", "x-timestamp", "x-signature"] {
        assert!(signed.allows_request(header));
    }
}

#[test]
fn signed_delivery_is_limited_to_the_declared_api_resource() {
    let base = Url::parse("https://api.dandanplay.net").unwrap();
    let api = base.join("/api/v2/comment/31?withRelated=true").unwrap();
    let policy = authorize("danmaku-dandanplay", &base, &api).unwrap();
    assert!(policy.allows_delivery(&api, &["accept", "x-appid", "x-timestamp", "x-signature"]));
    for name in ["authorization", "range", "x-token", "user-agent", "cookie"] {
        assert!(!policy.allows_delivery(&api, &[name]));
    }
    for path in [
        "/api/v2/comment/",
        "/api/v2/search/episodes",
        "/api/v2/comment/7%2F..",
        "/api/v2/comment/7/other",
        "https://other.example/api/v2/comment/7",
        "http://api.dandanplay.net/api/v2/comment/7",
    ] {
        assert!(
            !policy.allows_delivery(&base.join(path).unwrap(), &[]),
            "{path}"
        );
    }
}

#[test]
fn static_grants_never_widen_the_connected_mount() {
    let base = Url::parse("https://connect.emby.media/mount/").unwrap();
    for address in [
        "https://connect.emby.media/mounted",
        "https://connect.emby.media/mount/%2E%2E/secret",
        "https://connect.emby.media/other",
        "https://user@connect.emby.media/mount/",
        "https://connect.emby.media.example/mount/",
        "http://connect.emby.media/mount/",
        "https://connect.emby.media:8443/mount/",
    ] {
        assert!(
            authorize("source-emby", &base, &Url::parse(address).unwrap()).is_none(),
            "{address}"
        );
    }
}
