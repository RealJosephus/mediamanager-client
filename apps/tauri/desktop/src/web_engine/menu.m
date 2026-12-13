#import <WebKit/WebKit.h>
#import <objc/runtime.h>

// Only the isolated WKContentWorld receives this handler. No page-world API,
// native commands, storage, URLs to load, or replies are exposed to the page.
@interface MMPageTarget : NSObject <WKScriptMessageHandler>
@property(nonatomic, copy) NSArray<NSString *> *pending;
@end

@implementation MMPageTarget
- (void)userContentController:(WKUserContentController *)controller didReceiveScriptMessage:(WKScriptMessage *)message {
    if (![message.body isKindOfClass:NSArray.class]) return;
    NSArray *parts = message.body;
    if (parts.count != 2) return;
    for (id part in parts) {
        if (![part isKindOfClass:NSString.class] || [part length] > 32768) return;
    }
    self.pending = parts;
}
@end

static const char menuKey;

void mm_install_page_menu(const void *view) {
    if (@available(macOS 11.0, *)) {
        WKWebView *webView = (__bridge WKWebView *)view;
        MMPageTarget *target = [[MMPageTarget alloc] init];
        objc_setAssociatedObject(webView, &menuKey, target, OBJC_ASSOCIATION_RETAIN_NONATOMIC);
        WKUserContentController *controller = webView.configuration.userContentController;
        WKContentWorld *world = [WKContentWorld worldWithName:@"dev.mediamanager.hittest"];
        [controller addScriptMessageHandler:target contentWorld:world name:@"pageTarget"];
        NSString *script =
            @"addEventListener('contextmenu', event => {"
             "  const node = event.composedPath().find(e => e instanceof Element);"
             "  if (!event.isTrusted || !node || node.closest('input,textarea,select') ||"
             "      node.isContentEditable || !getSelection()?.isCollapsed) return;"
             "  const link = node.closest('a[href],area[href]');"
             "  const media = node.closest('img,video,audio');"
             "  event.preventDefault();"
             "  window.webkit.messageHandlers.pageTarget.postMessage(["
             "    String(link?.href || ''), String(media?.currentSrc || media?.src || '')]);"
             "}, true);";
        [controller addUserScript:[[WKUserScript alloc] initWithSource:script
            injectionTime:WKUserScriptInjectionTimeAtDocumentStart forMainFrameOnly:NO inContentWorld:world]];
    }
}

void mm_take_page_menu(const void *view, void *context, void (*read)(void *, const char *, const char *)) {
    MMPageTarget *target = objc_getAssociatedObject((__bridge WKWebView *)view, &menuKey);
    NSArray<NSString *> *parts = target.pending;
    if (!parts) return;
    target.pending = nil;
    read(context, parts[0].UTF8String, parts[1].UTF8String);
}

void mm_suspend_page_media(const void *view, bool enabled) {
    if (@available(macOS 12.0, *)) {
        WKWebView *webView = (__bridge WKWebView *)view;
        [webView setAllMediaPlaybackSuspended:enabled completionHandler:nil];
    }
}

API_AVAILABLE(macos(11.3))
@interface MMTargetDownloads : NSObject <WKDownloadDelegate>
@property(nonatomic, strong) NSMutableDictionary<NSValue *, WKDownload *> *items;
@end

typedef bool (*MMCheckURL)(void *, const char *);
typedef void (*MMDownloadResult)(void *, const char *, bool);
API_AVAILABLE(macos(11.3))
@interface MMTargetTransfer : NSObject
@property(nonatomic, assign) void *context;
@property(nonatomic, assign) MMCheckURL check;
@property(nonatomic, assign) MMDownloadResult report;
@property(nonatomic, copy) NSString *suggestion;
@property(nonatomic, strong) NSURL *temporary;
@end

@implementation MMTargetTransfer
- (void)dealloc {
    if (_context) _report(_context, NULL, false);
}
@end

static const char downloadsKey, transferKey;

@implementation MMTargetDownloads
- (instancetype)init {
    if ((self = [super init])) _items = [NSMutableDictionary dictionary];
    return self;
}
- (void)dealloc {
    for (WKDownload *download in _items.allValues) [download cancel:nil];
}
- (void)finish:(WKDownload *)download success:(BOOL)success {
    MMTargetTransfer *task = objc_getAssociatedObject(download, &transferKey);
    if (task.context) {
        void *ctx = task.context;
        task.context = NULL;
        task.report(ctx, task.suggestion.UTF8String, success);
    }
    [_items removeObjectForKey:[NSValue valueWithNonretainedObject:download]];
}
- (void)download:(WKDownload *)download decideDestinationUsingResponse:(NSURLResponse *)response
    suggestedFilename:(NSString *)name completionHandler:(void (^)(NSURL *))reply {
    MMTargetTransfer *task = objc_getAssociatedObject(download, &transferKey);
    if (!task.context || !task.check(task.context, response.URL.absoluteString.UTF8String)) {
        reply(nil);
        [self finish:download success:NO];
        return;
    }
    task.suggestion = name;
    reply(task.temporary);
}
- (void)download:(WKDownload *)download willPerformHTTPRedirection:(NSHTTPURLResponse *)response
       newRequest:(NSURLRequest *)request decisionHandler:(void (^)(WKDownloadRedirectPolicy))reply {
    MMTargetTransfer *task = objc_getAssociatedObject(download, &transferKey);
    BOOL allow = task.context && task.check(task.context, request.URL.absoluteString.UTF8String);
    reply(allow ? WKDownloadRedirectPolicyAllow : WKDownloadRedirectPolicyCancel);
    if (!allow) [self finish:download success:NO];
}
- (void)downloadDidFinish:(WKDownload *)download { [self finish:download success:YES]; }
- (void)download:(WKDownload *)download didFailWithError:(NSError *)error resumeData:(NSData *)resumeData {
    [self finish:download success:NO];
}
@end

void mm_download_target(const void *view, const char *address, const char *temporary, void *ctx,
                        MMCheckURL check, MMDownloadResult report) {
    if (@available(macOS 11.3, *)) {
        WKWebView *web = (__bridge WKWebView *)view;
        NSURL *url = [NSURL URLWithString:[NSString stringWithUTF8String:address]];
        if (!url) { report(ctx, NULL, false); return; }
        MMTargetDownloads *owner = objc_getAssociatedObject(web, &downloadsKey);
        if (!owner) {
            owner = [[MMTargetDownloads alloc] init];
            objc_setAssociatedObject(web, &downloadsKey, owner, OBJC_ASSOCIATION_RETAIN_NONATOMIC);
        }
        MMTargetTransfer *task = [[MMTargetTransfer alloc] init];
        task.context = ctx;
        task.check = check;
        task.report = report;
        task.temporary = [NSURL fileURLWithPath:[NSString stringWithUTF8String:temporary]];
        __weak MMTargetDownloads *weakOwner = owner;
        [web startDownloadUsingRequest:[NSURLRequest requestWithURL:url] completionHandler:^(WKDownload *download) {
            MMTargetDownloads *current = weakOwner;
            if (!current) { [download cancel:nil]; return; }
            objc_setAssociatedObject(download, &transferKey, task, OBJC_ASSOCIATION_RETAIN_NONATOMIC);
            current.items[[NSValue valueWithNonretainedObject:download]] = download;
            download.delegate = current;
        }];
    } else {
        report(ctx, NULL, false);
    }
}

bool mm_can_download_target(void) {
    if (@available(macOS 11.3, *)) return true;
    return false;
}

void mm_check_profile(const void *view, const char *origin, const char *names,
                      void *context, void (*done)(void *, bool)) {
    WKWebView *webView = (__bridge WKWebView *)view;
    NSString *host = [NSURL URLWithString:[NSString stringWithUTF8String:origin]].host.lowercaseString;
    NSSet *keys = [NSSet setWithArray:[[NSString stringWithUTF8String:names] componentsSeparatedByString:@","]];
    [webView.configuration.websiteDataStore.httpCookieStore getAllCookies:^(NSArray<NSHTTPCookie *> *cookies) {
        for (NSHTTPCookie *cookie in cookies) {
            NSString *domain = cookie.domain.lowercaseString;
            BOOL matches = [host isEqualToString:domain] || ([domain hasPrefix:@"."] &&
                ([host isEqualToString:[domain substringFromIndex:1]] || [host hasSuffix:domain]));
            if (matches && [keys containsObject:cookie.name] && [cookie.path isEqualToString:@"/"] &&
                (!cookie.expiresDate || cookie.expiresDate.timeIntervalSinceNow > 0)) {
                done(context, true);
                return;
            }
        }
        done(context, false);
    }];
}

void mm_prefer_page_layout(const void *view, bool mobile) {
    WKWebView *webView = (__bridge WKWebView *)view;
    webView.configuration.defaultWebpagePreferences.preferredContentMode =
        mobile ? WKContentModeMobile : WKContentModeDesktop;
}

int32_t mm_page_fullscreen(const void *view) {
    if (@available(macOS 13.0, *)) {
        WKWebView *webView = (__bridge WKWebView *)view;
        return webView.fullscreenState != WKFullscreenStateNotInFullscreen;
    }
    return -1;
}
