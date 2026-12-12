#import <WebKit/WebKit.h>

// The Rust caller validates the kind and time range. No default store lookup is
// permitted here, including when a private tab is the only remaining renderer.
void mm_web_data(const void *view, uint32_t kind, const char *name, uint32_t hours,
                 void *context, void (*complete)(void *, const char *)) {
    WKWebView *webView = (__bridge WKWebView *)view;
    WKWebsiteDataStore *store = webView.configuration.websiteDataStore;
    NSString *site = [NSString stringWithUTF8String:name];
    NSSet<NSString *> *types = WKWebsiteDataStore.allWebsiteDataTypes;
    if (kind == 2) types = [NSSet setWithObject:WKWebsiteDataTypeCookies];
    if (kind == 3) {
        NSMutableSet *storage = [NSMutableSet setWithObjects:WKWebsiteDataTypeLocalStorage,
            WKWebsiteDataTypeSessionStorage, WKWebsiteDataTypeIndexedDBDatabases,
            WKWebsiteDataTypeWebSQLDatabases, WKWebsiteDataTypeOfflineWebApplicationCache, nil];
        if (@available(macOS 10.13.4, *)) {
            [storage addObject:WKWebsiteDataTypeServiceWorkerRegistrations];
            [storage addObject:WKWebsiteDataTypeFetchCache];
        }
        types = storage;
    }
    if (kind == 4) types = [NSSet setWithObjects:WKWebsiteDataTypeDiskCache, WKWebsiteDataTypeMemoryCache, nil];

    void (^done)(void) = ^{ complete(context, "null"); };
    if (kind && site.length == 0) {
        NSDate *from = hours ? [NSDate dateWithTimeIntervalSinceNow:-3600.0 * hours] : NSDate.distantPast;
        [store removeDataOfTypes:types modifiedSince:from completionHandler:done];
        return;
    }
    [store fetchDataRecordsOfTypes:types completionHandler:^(NSArray<WKWebsiteDataRecord *> *records) {
        if (!kind) {
            NSMutableArray *names = [NSMutableArray array];
            for (WKWebsiteDataRecord *record in records) [names addObject:record.displayName];
            NSData *json = [NSJSONSerialization dataWithJSONObject:@{@"items": names} options:0 error:nil];
            NSString *reply = [[NSString alloc] initWithData:json encoding:NSUTF8StringEncoding];
            complete(context, reply.UTF8String);
            return;
        }
        NSMutableArray *matches = [NSMutableArray array];
        for (WKWebsiteDataRecord *record in records) {
            if ([record.displayName isEqualToString:site]) [matches addObject:record];
        }
        if (!matches.count) { complete(context, NULL); return; }
        [store removeDataOfTypes:types forDataRecords:matches completionHandler:done];
    }];
}
