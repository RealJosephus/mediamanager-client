#import "include/MMWebProxy.h"
#import <Network/Network.h>

bool mm_web_proxy_supported(void) {
    if (@available(macOS 14.0, iOS 17.0, *)) {
        return [WKWebsiteDataStore instancesRespondToSelector:@selector(setProxyConfigurations:)];
    }
    return false;
}

bool MMSetWebStoreProxy(WKWebsiteDataStore *store, const char *endpoint) {
    if (!NSThread.isMainThread) return false;
    if (@available(macOS 14.0, iOS 17.0, *)) {
        if (!mm_web_proxy_supported()) return true;
        // WKDownload, navigation, subresources and extension work all use
        // the profile's network session. Never select WebKit's default store
        // here, and never keep a private profile alive after its owner exits.
        static NSHashTable<WKWebsiteDataStore *> *profiles;
        if (!profiles) profiles = [NSHashTable weakObjectsHashTable];
        NSArray<nw_proxy_config_t> *routes = nil;
        if (endpoint) {
            NSString *raw = [NSString stringWithUTF8String:endpoint];
            NSURLComponents *url = raw ? [NSURLComponents componentsWithString:raw] : nil;
            if (![url.scheme isEqualToString:@"http"] || ![url.host isEqualToString:@"127.0.0.1"] ||
                url.port.integerValue < 1 || url.port.integerValue > UINT16_MAX ||
                !url.user.length || !url.password.length || url.path.length || url.query || url.fragment) {
                return false;
            }
            nw_endpoint_t target = nw_endpoint_create_host("127.0.0.1", url.port.stringValue.UTF8String);
            if (!target) return false;
            nw_proxy_config_t proxy = nw_proxy_config_create_http_connect(target, NULL);
            if (!proxy) return false;
            nw_proxy_config_set_username_and_password(proxy, url.user.UTF8String, url.password.UTF8String);
            nw_proxy_config_set_failover_allowed(proxy, false);
            routes = @[proxy];
        }
        if (store) {
            // Reapplying even an equivalent configuration can interrupt
            // active transfers when a second tab opens in the same profile.
            if (![profiles containsObject:store]) {
                if (routes || store.proxyConfigurations.count) store.proxyConfigurations = routes;
                [profiles addObject:store];
            }
        } else {
            for (WKWebsiteDataStore *profile in profiles.allObjects) {
                if (routes || profile.proxyConfigurations.count) profile.proxyConfigurations = routes;
            }
        }
    }
    // Older OS versions have no public per-store proxy API.
    return true;
}
