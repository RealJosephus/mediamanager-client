#import <WebKit/WebKit.h>

void mm_compile_filters(const char *source, void *context, void (*callback)(void *, void *)) {
    if (@available(macOS 10.13, *)) {
        NSString *json = [NSString stringWithUTF8String:source];
        [WKContentRuleListStore.defaultStore compileContentRuleListForIdentifier:@"dev.mediamanager.subscriptions"
            encodedContentRuleList:json completionHandler:^(WKContentRuleList *rules, NSError *error) {
                callback(context, error ? NULL : (__bridge_retained void *)rules);
            }];
    } else {
        callback(context, NULL);
    }
}

void mm_release_filters(void *rules) {
    if (rules) CFRelease(rules);
}

void mm_apply_filters(const void *view, void *rules) {
    if (@available(macOS 10.13, *)) {
        WKWebView *webView = (__bridge WKWebView *)view;
        WKUserContentController *controller = webView.configuration.userContentController;
        [controller removeAllContentRuleLists];
        if (rules) [controller addContentRuleList:(__bridge WKContentRuleList *)rules];
    }
}
