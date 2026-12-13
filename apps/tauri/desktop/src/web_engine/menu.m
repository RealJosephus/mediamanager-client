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
