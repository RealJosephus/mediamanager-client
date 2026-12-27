#import <AppKit/AppKit.h>
#import "MMWebExtensions.h"
#import "MMWebProxy.h"

// Drive only the two user decisions. Package import, grants, the content world,
// the action popover and the per-profile data stores use the shipping code.
@interface MMWebExtensions (TestAccess)
- (void)importFolder:(NSURL *)folder;
@property (nonatomic, readonly) WKWebExtensionAction *popup;
@end

@interface TestProfile : MMWebExtensions
@property (nonatomic, strong) NSURL *selection;
@property (nonatomic, assign) BOOL approve;
@end
@implementation TestProfile
- (void)pick { [self importFolder:self.selection]; }
- (void)confirm:(NSString *)name permissions:(NSArray *)access completion:(void (^)(BOOL))completion {
    NSCAssert([name isEqual:@"Page marker"] && [access containsObject:@"storage"], @"Missing permission disclosure");
    completion(self.approve);
}
@end

static void waitUntil(BOOL (^ready)(void)) {
    NSDate *deadline = [NSDate dateWithTimeIntervalSinceNow:20];
    while (!ready()) {
        NSCAssert(deadline.timeIntervalSinceNow > 0, @"WebKit timeout");
        [NSRunLoop.currentRunLoop runUntilDate:[NSDate dateWithTimeIntervalSinceNow:0.02]];
    }
}

static NSArray *request(TestProfile *profile, NSString *kind, NSString *identifier, NSWindow *window, WKWebView *view) {
    __block NSArray *items = nil;
    [profile request:kind identifier:identifier view:view presenter:window completion:^(NSDictionary *result, NSString *failure) {
        NSCAssert(!failure, @"Extension operation %@ failed: %@", kind, failure);
        items = result[@"items"];
    }];
    waitUntil(^BOOL{ return items != nil; });
    return items;
}

static WKWebView *checkPage(TestProfile *profile, NSWindow *window, NSURL *url, BOOL expected) {
    WKWebViewConfiguration *config = [WKWebViewConfiguration new];
    [profile configure:config];
    config.websiteDataStore = config.webExtensionController.configuration.defaultWebsiteDataStore;
    WKWebView *view = [[WKWebView alloc] initWithFrame:window.contentView.bounds configuration:config];
    [window.contentView addSubview:view];
    [profile attach:view];
    [profile activate:view];
    [view loadRequest:[NSURLRequest requestWithURL:url]];
    waitUntil(^BOOL{ return !view.loading && [view.title isEqual:@"Ready"]; });
    __block NSNumber *marked = nil;
    [view evaluateJavaScript:@"document.documentElement.dataset.marked === 'yes'" completionHandler:^(id value, NSError *error) {
        NSCAssert(!error, @"Missing document");
        marked = value;
    }];
    waitUntil(^BOOL{ return marked != nil; });
    NSCAssert(marked.boolValue == expected, @"Wrong profile or renderer received the marker");
    return view;
}

static void testProxy(NSWindow *window) {
    WKWebsiteDataStore *unowned = WKWebsiteDataStore.nonPersistentDataStore;
    WKWebsiteDataStore *store = WKWebsiteDataStore.nonPersistentDataStore;
    const char *endpoint = "http://fixture:token@127.0.0.1:17824";
    NSCAssert(mm_web_proxy_supported(), @"Missing WebKit proxy support");
    NSCAssert(!MMSetWebStoreProxy(store, "http://fixture:token@other.invalid:17824"), @"Accepted non-bridge");
    NSCAssert(MMSetWebStoreProxy(store, endpoint) && store.proxyConfigurations.count == 1, @"Missing proxy");
    WKWebViewConfiguration *config = [WKWebViewConfiguration new];
    config.websiteDataStore = store;
    WKWebView *view = [[WKWebView alloc] initWithFrame:window.contentView.bounds configuration:config];
    [window.contentView addSubview:view];
    [view loadRequest:[NSURLRequest requestWithURL:[NSURL URLWithString:@"http://web-proxy.invalid:17825/"]]];
    waitUntil(^BOOL{ return !view.loading && [view.title isEqual:@"Proxied"]; });
    NSCAssert(MMSetWebStoreProxy(nil, endpoint) && !unowned.proxyConfigurations.count, @"Touched an unrelated profile");
    NSCAssert(MMSetWebStoreProxy(nil, NULL) && !store.proxyConfigurations.count, @"Failed to restore system policy");
    [view removeFromSuperview];
}

static TestProfile *newProfile(NSUUID *uuid) {
    return [[TestProfile alloc] initWithIdentifier:uuid store:[WKWebsiteDataStore dataStoreForIdentifier:uuid]];
}

int main(int argc, const char *argv[]) {
    @autoreleasepool {
        NSCAssert(argc == 2, @"Missing loopback URL");
        [NSApplication sharedApplication];
        [NSApp setActivationPolicy:NSApplicationActivationPolicyRegular];
        [NSApp finishLaunching];
        NSWindow *window = [[NSWindow alloc] initWithContentRect:NSMakeRect(100, 100, 640, 480)
            styleMask:NSWindowStyleMaskTitled backing:NSBackingStoreBuffered defer:NO];
        [window makeKeyAndOrderFront:nil];
        testProxy(window);
        NSURL *url = [NSURL URLWithString:@(argv[1])];
        NSUUID *uuid = NSUUID.UUID, *separate = NSUUID.UUID;
        TestProfile *profile = newProfile(uuid);
        NSCAssert(!request(profile, @"list", nil, window, nil).count, @"New profile was not empty");
        profile.localizedLabels = @{@"Unknown extension.": @"Missing package"};
        __block NSString *diagnostic = nil;
        [profile request:@"enable" identifier:@"unavailable" view:nil presenter:window completion:^(NSDictionary *result, NSString *failure) {
            diagnostic = failure;
        }];
        waitUntil(^BOOL{ return diagnostic != nil; });
        NSCAssert([diagnostic isEqual:@"Missing package"], @"Missing native translation");
        profile.localizedLabels = @{};
        NSFileManager *fm = NSFileManager.defaultManager;
        NSURL *fixture = [fm.temporaryDirectory URLByAppendingPathComponent:NSUUID.UUID.UUIDString isDirectory:YES];
        NSCAssert([fm createDirectoryAtURL:fixture withIntermediateDirectories:YES attributes:nil error:nil], @"Cannot create fixture");
        NSDictionary *manifest = @{@"manifest_version": @3, @"name": @"Page marker", @"version": @"1.0",
            @"description": @"Mark test pages on the local server and present an action popup.",
            @"permissions": @[@"storage"], @"host_permissions": @[@"http://127.0.0.1/*"],
            @"content_scripts": @[@{@"matches": @[@"http://127.0.0.1/*"], @"js": @[@"marker.js"], @"run_at": @"document_end"}],
            @"action": @{@"default_popup": @"popup.html"}};
        NSDictionary *files = @{@"manifest.json": [NSJSONSerialization dataWithJSONObject:manifest options:0 error:nil],
            @"marker.js": [@"document.documentElement.dataset.marked='yes';" dataUsingEncoding:NSUTF8StringEncoding],
            @"popup.html": [@"<!doctype html><title>Popup</title><p>Extension action</p>" dataUsingEncoding:NSUTF8StringEncoding]};
        for (NSString *name in files) {
            NSCAssert([files[name] writeToURL:[fixture URLByAppendingPathComponent:name] atomically:YES], @"Cannot write fixture");
        }
        profile.selection = fixture;
        NSCAssert(!request(profile, @"install", nil, window, nil).count, @"Denied install remained");
        profile.approve = YES;
        NSArray *items = request(profile, @"install", nil, window, nil);
        NSCAssert(items.count == 1 && [items[0][@"enabled"] boolValue] && [items[0][@"hasAction"] boolValue], @"Not installed");
        NSString *identifier = items[0][@"id"];
        [fm removeItemAtURL:fixture error:nil];
        WKWebView *view = checkPage(profile, window, url, YES);
        request(profile, @"perform", identifier, window, view);
        waitUntil(^BOOL{ return profile.popup.popupPopover.isShown && [profile.popup.popupWebView.title isEqual:@"Popup"]; });
        [profile detach:view];
        [view removeFromSuperview];
        [profile invalidate];
        TestProfile *other = newProfile(separate);
        NSCAssert(!request(other, @"list", nil, window, nil).count, @"Leaked extension across profiles");
        WKWebView *isolated = checkPage(other, window, url, NO);
        [other detach:isolated];
        [isolated removeFromSuperview];
        [other invalidate];
        TestProfile *restored = newProfile(uuid);
        NSCAssert([request(restored, @"list", nil, window, nil)[0][@"enabled"] boolValue], @"Extension was not restored");
        NSCAssert(![request(restored, @"disable", identifier, window, nil)[0][@"enabled"] boolValue], @"Still active");
        WKWebView *disabled = checkPage(restored, window, url, NO);
        [restored detach:disabled];
        [disabled removeFromSuperview];
        request(restored, @"enable", identifier, window, nil);
        NSCAssert(!request(restored, @"remove", identifier, window, nil).count, @"Extension was not removed");
        [restored invalidate];
        for (NSUUID *key in @[uuid, separate]) {
            __block BOOL erased = NO;
            [MMWebExtensions erase:key completion:^(BOOL ok) { erased = ok; }];
            waitUntil(^BOOL{ return erased; });
        }
    }
    return 0;
}
