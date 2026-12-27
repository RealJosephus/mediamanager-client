#import "include/MMWebExtensions.h"
#import "include/MMWebProxy.h"
#import <UniformTypeIdentifiers/UniformTypeIdentifiers.h>

#if TARGET_OS_OSX
#import <AppKit/AppKit.h>
#else
#import <UIKit/UIKit.h>
#endif

typedef void (^MMExtensionReply)(NSDictionary<NSString *, id> * _Nullable, NSString * _Nullable);

static NSURL *profileDirectory(NSUUID *identifier) {
    NSURL *base = [NSFileManager.defaultManager URLsForDirectory:NSApplicationSupportDirectory inDomains:NSUserDomainMask].firstObject;
    return [[base URLByAppendingPathComponent:@"WebExtensions" isDirectory:YES]
                  URLByAppendingPathComponent:identifier.UUIDString isDirectory:YES];
}

static BOOL validID(NSString *value) {
    static NSCharacterSet *invalid;
    static dispatch_once_t once;
    dispatch_once(&once, ^{
        invalid = [NSCharacterSet characterSetWithCharactersInString:@"0123456789abcdef"].invertedSet;
    });
    return value.length == 32 && [value rangeOfCharacterFromSet:invalid].location == NSNotFound;
}

// Only regular files and directories enter an app-owned snapshot. Do not retain
// access to a picked location, follow links, or install a live editable tree.
static BOOL snapshot(NSURL *folder, NSURL *target) {
    NSFileManager *fm = NSFileManager.defaultManager;
    NSArray *keys = @[NSURLIsRegularFileKey, NSURLIsDirectoryKey, NSURLIsSymbolicLinkKey, NSURLFileSizeKey];
    NSDictionary *source = [folder resourceValuesForKeys:keys error:nil];
    if (![source[NSURLIsDirectoryKey] boolValue] || [source[NSURLIsSymbolicLinkKey] boolValue] ||
        ![fm createDirectoryAtURL:target withIntermediateDirectories:YES attributes:nil error:nil]) return NO;
    __block BOOL readable = YES;
    NSDirectoryEnumerator *contents = [fm enumeratorAtURL:folder includingPropertiesForKeys:keys options:0
        errorHandler:^BOOL(NSURL *file, NSError *error) { readable = NO; return NO; }];
    NSUInteger count = 0;
    unsigned long long bytes = 0;
    NSArray *root = folder.URLByStandardizingPath.pathComponents;
    for (NSURL *file in contents) {
        NSDictionary *info = [file resourceValuesForKeys:keys error:nil];
        NSArray *parts = file.URLByStandardizingPath.pathComponents;
        if (!info || [info[NSURLIsSymbolicLinkKey] boolValue] || ++count > 16384 || parts.count <= root.count ||
            ![[parts subarrayWithRange:NSMakeRange(0, root.count)] isEqual:root]) return NO;
        NSURL *dest = target;
        for (NSUInteger i = root.count; i < parts.count; ++i) dest = [dest URLByAppendingPathComponent:parts[i]];
        if ([info[NSURLIsDirectoryKey] boolValue]) {
            if (![fm createDirectoryAtURL:dest withIntermediateDirectories:NO attributes:nil error:nil]) return NO;
        } else {
            if (![info[NSURLIsRegularFileKey] boolValue] || !info[NSURLFileSizeKey]) return NO;
            unsigned long long size = [info[NSURLFileSizeKey] unsignedLongLongValue];
            if (size > 128ULL * 1024 * 1024 - bytes) return NO;
            bytes += size;
            if (![fm copyItemAtURL:file toURL:dest error:nil]) return NO;
            NSNumber *regular = nil, *symbolic = nil;
            if (![dest getResourceValue:&regular forKey:NSURLIsRegularFileKey error:nil] || !regular.boolValue ||
                ![dest getResourceValue:&symbolic forKey:NSURLIsSymbolicLinkKey error:nil] || symbolic.boolValue) return NO;
        }
    }
    return readable && [fm fileExistsAtPath:[target URLByAppendingPathComponent:@"manifest.json"].path];
}

API_AVAILABLE(macos(15.4), ios(18.4))
@interface MMExtensionTab : NSObject <WKWebExtensionTab>
@property (nonatomic, weak) WKWebView *view;
@property (nonatomic, weak) id<WKWebExtensionWindow> window;
@end

@implementation MMExtensionTab
- (id<WKWebExtensionWindow>)windowForWebExtensionContext:(WKWebExtensionContext *)context { return self.window; }
- (WKWebView *)webViewForWebExtensionContext:(WKWebExtensionContext *)context { return self.view; }
- (NSString *)titleForWebExtensionContext:(WKWebExtensionContext *)context { return self.view.title; }
@end

@interface MMWebExtensions () <WKWebExtensionWindow, WKWebExtensionControllerDelegate
#if !TARGET_OS_OSX
    , UIDocumentPickerDelegate, UIAdaptivePresentationControllerDelegate
#endif
>
@property (nonatomic, strong) WKWebExtensionController *controller;
@property (nonatomic, strong) NSURL *directory;
@property (nonatomic, strong) NSMutableArray<MMExtensionTab *> *tabs;
@property (nonatomic, weak) MMExtensionTab *current;
@property (nonatomic, strong) NSMutableDictionary<NSString *, WKWebExtensionContext *> *contexts;
@property (nonatomic, strong) NSMutableDictionary<NSString *, NSDictionary *> *packages;
@property (nonatomic, strong) NSMutableDictionary<NSString *, NSString *> *failures;
@property (nonatomic, weak) id presenter;
@property (nonatomic, strong) WKWebExtensionAction *popup;
@property (nonatomic, copy) MMExtensionReply pending;
@property (nonatomic, assign) BOOL restored;
@property (nonatomic, assign) BOOL closed;
#if TARGET_OS_OSX
@property (nonatomic, strong) NSOpenPanel *picker;
@property (nonatomic, strong) NSAlert *prompt;
#else
@property (nonatomic, strong) UIDocumentPickerViewController *picker;
@property (nonatomic, strong) UIAlertController *prompt;
#endif
@end

@implementation MMWebExtensions
- (instancetype)initWithIdentifier:(NSUUID *)identifier store:(WKWebsiteDataStore *)store {
    if ((self = [super init])) {
        WKWebExtensionControllerConfiguration *config = [WKWebExtensionControllerConfiguration configurationWithIdentifier:identifier];
        config.defaultWebsiteDataStore = store;
        _directory = profileDirectory(identifier);
        _localizedLabels = @{};
        _controller = [[WKWebExtensionController alloc] initWithConfiguration:config];
        _controller.delegate = self;
        _tabs = [NSMutableArray array];
        _contexts = [NSMutableDictionary dictionary];
        _packages = [NSMutableDictionary dictionary];
        _failures = [NSMutableDictionary dictionary];
        [_controller didOpenWindow:self];
        [_controller didFocusWindow:self];
    }
    return self;
}

- (void)configure:(WKWebViewConfiguration *)config { config.webExtensionController = self.controller; }
- (void)attach:(WKWebView *)view {
    MMExtensionTab *tab = [MMExtensionTab new];
    tab.view = view;
    tab.window = self;
    [self.tabs addObject:tab];
    [self.controller didOpenTab:tab];
}
- (void)activate:(WKWebView *)view {
    for (MMExtensionTab *tab in self.tabs) if (tab.view == view && tab != self.current) {
        MMExtensionTab *previous = self.current;
        self.current = tab;
        [self.controller didActivateTab:tab previousActiveTab:previous];
        return;
    }
}
- (void)detach:(WKWebView *)view {
    for (MMExtensionTab *tab in self.tabs.copy) if (tab.view == view) {
        if (self.current == tab) {
            [self.popup closePopup];
            self.current = nil;
        }
        [self.tabs removeObject:tab];
        [self.controller didCloseTab:tab windowIsClosing:NO];
    }
}

- (NSArray *)tabsForWebExtensionContext:(WKWebExtensionContext *)context { return self.tabs.copy; }
- (id<WKWebExtensionTab>)activeTabForWebExtensionContext:(WKWebExtensionContext *)context { return self.current; }
- (NSArray *)webExtensionController:(WKWebExtensionController *)controller openWindowsForExtensionContext:(WKWebExtensionContext *)context {
    return @[self];
}
- (id<WKWebExtensionWindow>)webExtensionController:(WKWebExtensionController *)controller focusedWindowForExtensionContext:(WKWebExtensionContext *)context {
    return self;
}

- (void)webExtensionController:(WKWebExtensionController *)controller presentPopupForAction:(WKWebExtensionAction *)action
          forExtensionContext:(WKWebExtensionContext *)context completionHandler:(void (^)(NSError *))completion {
    if (!self.closed && self.presenter && self.contexts[context.uniqueIdentifier] == context && action.presentsPopup) {
        [self.popup closePopup];
        self.popup = action;
#if TARGET_OS_OSX
        NSWindow *window = self.presenter;
        NSPopover *popup = action.popupPopover;
        if (window.isVisible && popup && window.contentView) {
            popup.behavior = NSPopoverBehaviorTransient;
            NSView *view = window.contentView;
            NSRect anchor = NSMakeRect(MAX(0, NSWidth(view.bounds) - 48), NSMaxY(view.bounds) - 44, 32, 24);
            [popup showRelativeToRect:anchor ofView:view preferredEdge:NSRectEdgeMinY];
            completion(nil);
            return;
        }
#else
        UIViewController *parent = self.presenter;
        UIViewController *popup = action.popupViewController;
        if (popup && parent.view.window && !parent.presentedViewController) {
            popup.modalPresentationStyle = UIModalPresentationPageSheet;
            [parent presentViewController:popup animated:YES completion:^{ completion(nil); }];
            return;
        }
#endif
    }
    completion([NSError errorWithDomain:@"WebExtensions" code:1 userInfo:nil]);
}

- (NSURL *)folder:(NSString *)identifier {
    return [self.directory URLByAppendingPathComponent:identifier isDirectory:YES];
}
- (NSURL *)receipt:(NSString *)identifier {
    return [[self folder:identifier] URLByAppendingPathComponent:@"package.plist"];
}
- (NSString *)text:(NSString *)literal {
    NSString *translation = self.localizedLabels[literal];
    return translation.length ? translation : literal;
}

- (void)finish:(NSString *)failure {
    MMExtensionReply reply = self.pending;
    if (!reply) return;
    self.pending = nil;
    if (failure) { reply(nil, [self text:failure]); return; }
    NSMutableArray *items = [NSMutableArray array];
    for (NSString *identifier in [self.packages.allKeys sortedArrayUsingSelector:@selector(compare:)]) {
        NSDictionary *package = self.packages[identifier];
        [items addObject:@{@"id": identifier, @"name": package[@"name"], @"version": package[@"version"],
            @"enabled": @(self.contexts[identifier] != nil), @"hasAction": package[@"action"],
            @"error": self.failures[identifier] ? [self text:self.failures[identifier]] : @""}];
    }
    reply(@{@"items": items}, nil);
}

- (void)confirm:(NSString *)name permissions:(NSArray<NSString *> *)access completion:(void (^)(BOOL))completion {
    NSString *message = [[self text:@"Install “{name}” in this browser profile?"]
        stringByReplacingOccurrencesOfString:@"{name}" withString:name];
    NSString *details = [NSString stringWithFormat:@"%@\n\n%@\n%@",
        [self text:@"This extension can change the pages you visit. Install only software you trust."],
        [self text:@"Requested access"], access.count ? [access componentsJoinedByString:@"\n"] : [self text:@"No additional permissions"]];
    if (!self.presenter || self.closed) { completion(NO); return; }
    __weak MMWebExtensions *owner = self;
#if TARGET_OS_OSX
    NSAlert *prompt = [NSAlert new];
    self.prompt = prompt;
    prompt.messageText = message;
    prompt.informativeText = details;
    [prompt addButtonWithTitle:[self text:@"Cancel"]];
    [prompt addButtonWithTitle:[self text:@"Install"]];
    [prompt beginSheetModalForWindow:self.presenter completionHandler:^(NSModalResponse result) {
        owner.prompt = nil;
        completion(result == NSAlertSecondButtonReturn);
    }];
#else
    UIViewController *parent = self.presenter;
    if (parent.presentedViewController) { completion(NO); return; }
    UIAlertController *prompt = [UIAlertController alertControllerWithTitle:message message:details preferredStyle:UIAlertControllerStyleAlert];
    self.prompt = prompt;
    [prompt addAction:[UIAlertAction actionWithTitle:[self text:@"Cancel"] style:UIAlertActionStyleCancel handler:^(UIAlertAction *action) {
        owner.prompt = nil;
        completion(NO);
    }]];
    [prompt addAction:[UIAlertAction actionWithTitle:[self text:@"Install"] style:UIAlertActionStyleDefault handler:^(UIAlertAction *action) {
        owner.prompt = nil;
        completion(YES);
    }]];
    [parent presentViewController:prompt animated:YES completion:nil];
#endif
}

- (void)load:(NSString *)identifier installing:(BOOL)installing completion:(void (^)(NSString *))completion {
    NSURL *resources = [[self folder:identifier] URLByAppendingPathComponent:@"Resources" isDirectory:YES];
    [WKWebExtension extensionWithResourceBaseURL:resources completionHandler:^(WKWebExtension *extension, NSError *error) {
        if (self.closed) return;
        if (error || !extension || extension.manifestVersion != 3 || !extension.displayName.length || extension.errors.count) {
            completion(@"Choose a valid, supported Manifest V3 extension.");
            return;
        }
        NSMutableSet *patterns = [extension.requestedPermissionMatchPatterns mutableCopy];
        [patterns unionSet:extension.allRequestedMatchPatterns];
        NSMutableArray *access = [extension.requestedPermissions.allObjects mutableCopy];
        for (WKWebExtensionMatchPattern *pattern in patterns) {
            if (!pattern.matchesAllURLs && ![@[@"http", @"https", @"*"] containsObject:pattern.scheme ?: @""]) {
                completion(@"This extension requests access outside web pages.");
                return;
            }
            [access addObject:pattern.string];
        }
        [access sortUsingSelector:@selector(compare:)];
        NSDictionary *package = @{@"name": extension.displayName, @"version": extension.displayVersion ?: @"",
            @"access": access, @"enabled": @YES, @"action": @(extension.manifest[@"action"] != nil)};
        void (^enable)(BOOL) = ^(BOOL approved) {
            if (self.closed || !approved) { completion(nil); return; }
            WKWebExtensionContext *context = [WKWebExtensionContext contextForExtension:extension];
            context.uniqueIdentifier = identifier;
            context.baseURL = [NSURL URLWithString:[NSString stringWithFormat:@"webkit-extension://%@/", identifier]];
            NSMutableDictionary *permissions = [NSMutableDictionary dictionary];
            for (NSString *permission in extension.requestedPermissions) permissions[permission] = NSDate.distantFuture;
            context.grantedPermissions = permissions;
            NSMutableDictionary *matches = [NSMutableDictionary dictionary];
            for (WKWebExtensionMatchPattern *pattern in patterns) matches[pattern] = NSDate.distantFuture;
            context.grantedPermissionMatchPatterns = matches;
            NSError *failure = nil;
            if (![self.controller loadExtensionContext:context error:&failure]) {
                completion(@"WebKit could not load this extension.");
                return;
            }
            if (![package writeToURL:[self receipt:identifier] atomically:YES]) {
                [self.controller unloadExtensionContext:context error:nil];
                completion(@"Could not save this extension.");
                return;
            }
            self.packages[identifier] = package;
            self.contexts[identifier] = context;
            [self.failures removeObjectForKey:identifier];
            completion(nil);
        };
        if (installing) [self confirm:extension.displayName permissions:access completion:enable];
        else if (![self.packages[identifier][@"access"] isEqual:access]) completion(@"The requested access changed. Reinstall this extension.");
        else enable(YES);
    }];
}

- (void)restore:(NSArray<NSString *> *)identifiers index:(NSUInteger)index completion:(void (^)(void))completion {
    if (self.closed) return;
    if (index == identifiers.count) {
        self.restored = YES;
        completion();
        return;
    }
    NSString *identifier = identifiers[index];
    [self load:identifier installing:NO completion:^(NSString *failure) {
        if (failure) self.failures[identifier] = failure;
        [self restore:identifiers index:index + 1 completion:completion];
    }];
}

- (void)importFolder:(NSURL *)folder {
    self.picker = nil;
    if (!folder || self.closed) { [self finish:nil]; return; }
    NSString *identifier = [NSUUID.UUID.UUIDString.lowercaseString stringByReplacingOccurrencesOfString:@"-" withString:@""];
    NSURL *root = [self folder:identifier];
    NSURL *resources = [root URLByAppendingPathComponent:@"Resources" isDirectory:YES];
    BOOL granted = [folder startAccessingSecurityScopedResource];
    dispatch_async(dispatch_get_global_queue(QOS_CLASS_USER_INITIATED, 0), ^{
        __block BOOL copied = NO;
        NSFileCoordinator *coordinator = [[NSFileCoordinator alloc] initWithFilePresenter:nil];
        [coordinator coordinateReadingItemAtURL:folder options:0 error:nil byAccessor:^(NSURL *source) {
            NSString *prefix = [source.URLByResolvingSymlinksInPath.path stringByAppendingString:@"/"];
            if (![resources.URLByResolvingSymlinksInPath.path hasPrefix:prefix]) copied = snapshot(source, resources);
        }];
        if (granted) [folder stopAccessingSecurityScopedResource];
        dispatch_async(dispatch_get_main_queue(), ^{
            void (^done)(NSString *) = ^(NSString *failure) {
                if (!self.packages[identifier]) [NSFileManager.defaultManager removeItemAtURL:root error:nil];
                [self finish:failure];
            };
            if (!copied || self.closed) {
                done(@"Select a readable unpacked extension folder with a manifest.json, no links and at most 128 MB.");
                return;
            }
            [self load:identifier installing:YES completion:done];
        });
    });
}

- (void)pick {
    if (!self.presenter || self.packages.count >= 64) { [self finish:@"Cannot add another extension."]; return; }
    __weak MMWebExtensions *owner = self;
#if TARGET_OS_OSX
    NSOpenPanel *panel = NSOpenPanel.openPanel;
    self.picker = panel;
    panel.canChooseDirectories = YES;
    panel.canChooseFiles = NO;
    panel.allowsMultipleSelection = NO;
    panel.prompt = [self text:@"Review extension"];
    [panel beginSheetModalForWindow:self.presenter completionHandler:^(NSModalResponse result) {
        [owner importFolder:result == NSModalResponseOK ? owner.picker.URL : nil];
    }];
#else
    UIViewController *parent = self.presenter;
    if (parent.presentedViewController) { [self finish:@"Close the current sheet first."]; return; }
    UIDocumentPickerViewController *picker = [[UIDocumentPickerViewController alloc] initForOpeningContentTypes:@[UTTypeFolder] asCopy:NO];
    self.picker = picker;
    picker.delegate = self;
    picker.allowsMultipleSelection = NO;
    picker.presentationController.delegate = self;
    [parent presentViewController:picker animated:YES completion:nil];
#endif
}

#if !TARGET_OS_OSX
- (void)documentPickerWasCancelled:(UIDocumentPickerViewController *)controller { [self importFolder:nil]; }
- (void)presentationControllerDidDismiss:(UIPresentationController *)controller {
    if (self.picker && controller.presentedViewController == self.picker) [self importFolder:nil];
}
- (void)documentPicker:(UIDocumentPickerViewController *)controller didPickDocumentsAtURLs:(NSArray<NSURL *> *)urls {
    if (controller.presentingViewController) {
        [controller dismissViewControllerAnimated:YES completion:^{ [self importFolder:urls.firstObject]; }];
    } else {
        [self importFolder:urls.firstObject];
    }
}
#endif

- (void)removeData:(NSString *)identifier completion:(void (^)(void))completion {
    NSSet *types = WKWebExtensionController.allExtensionDataTypes;
    [self.controller fetchDataRecordsOfTypes:types completionHandler:^(NSArray<WKWebExtensionDataRecord *> *records) {
        NSMutableArray *selected = [NSMutableArray array];
        for (WKWebExtensionDataRecord *record in records) if (!identifier || [record.uniqueIdentifier isEqual:identifier]) {
            [selected addObject:record];
        }
        if (!selected.count) { completion(); return; }
        [self.controller removeDataOfTypes:types fromDataRecords:selected completionHandler:completion];
    }];
}

- (void)request:(NSString *)kind identifier:(NSString *)identifier view:(WKWebView *)view
      presenter:(id)presenter completion:(MMExtensionReply)completion {
    if (self.closed || self.pending) { completion(nil, [self text:@"The extension profile is unavailable."]); return; }
    self.presenter = presenter;
    self.pending = completion;
    if ([kind isEqual:@"list"]) {
        if (self.restored) { [self finish:nil]; return; }
        NSMutableArray *enabled = [NSMutableArray array];
        for (NSURL *url in [NSFileManager.defaultManager contentsOfDirectoryAtURL:self.directory
            includingPropertiesForKeys:nil options:0 error:nil]) {
            NSString *key = url.lastPathComponent;
            if (!validID(key)) continue;
            NSDictionary *package = [NSDictionary dictionaryWithContentsOfURL:[self receipt:key]];
            if (!package[@"name"] || !package[@"version"] || !package[@"action"] || !package[@"access"]) continue;
            self.packages[key] = package;
            if ([package[@"enabled"] boolValue]) [enabled addObject:key];
        }
        [self restore:enabled index:0 completion:^{ [self finish:nil]; }];
        return;
    }
    if (!self.restored) { [self finish:@"Open this extension profile first."]; return; }
    if ([kind isEqual:@"install"]) { [self pick]; return; }
    if (!validID(identifier) || !self.packages[identifier]) { [self finish:@"Unknown extension."]; return; }
    WKWebExtensionContext *context = self.contexts[identifier];
    if ([kind isEqual:@"perform"]) {
        if (!view || self.current.view != view || !context || ![context actionForTab:self.current].enabled ||
            ![self.packages[identifier][@"action"] boolValue]) {
            [self finish:@"The extension action is unavailable on this tab."];
            return;
        }
        [context userGesturePerformedInTab:self.current];
        [context performActionForTab:self.current];
        [self finish:nil];
    } else if ([kind isEqual:@"enable"]) {
        if (context) { [self finish:nil]; return; }
        [self load:identifier installing:NO completion:^(NSString *failure) { [self finish:failure]; }];
    } else if ([kind isEqual:@"disable"] || [kind isEqual:@"remove"]) {
        NSMutableDictionary *package = [self.packages[identifier] mutableCopy];
        package[@"enabled"] = @NO;
        if (![package writeToURL:[self receipt:identifier] atomically:YES]) {
            [self finish:@"Could not disable this extension."];
            return;
        }
        if (context && ![self.controller unloadExtensionContext:context error:nil]) {
            [self.packages[identifier] writeToURL:[self receipt:identifier] atomically:YES];
            [self finish:@"The extension is still running."];
            return;
        }
        self.packages[identifier] = package;
        [self.contexts removeObjectForKey:identifier];
        [self.failures removeObjectForKey:identifier];
        if ([kind isEqual:@"disable"]) { [self finish:nil]; return; }
        [self removeData:identifier completion:^{
            if (![NSFileManager.defaultManager removeItemAtURL:[self folder:identifier] error:nil]) {
                [self finish:@"Could not remove the extension files."];
                return;
            }
            [self.packages removeObjectForKey:identifier];
            [self finish:nil];
        }];
    } else [self finish:@"Invalid extension operation."];
}

- (void)invalidate {
    if (self.closed) return;
    self.closed = YES;
    [self finish:@"The extension profile closed."];
    [self.popup closePopup];
    self.popup = nil;
#if TARGET_OS_OSX
    [self.picker cancel:nil];
    if (self.prompt.window.sheetParent) [self.prompt.window.sheetParent endSheet:self.prompt.window];
#else
    [self.picker dismissViewControllerAnimated:NO completion:nil];
    [self.prompt dismissViewControllerAnimated:NO completion:nil];
#endif
    self.picker = nil;
    self.prompt = nil;
    for (WKWebExtensionContext *context in self.contexts.allValues) [self.controller unloadExtensionContext:context error:nil];
    [self.contexts removeAllObjects];
    [self.controller didCloseWindow:self];
    self.controller.delegate = nil;
    [self.tabs removeAllObjects];
}

+ (void)erase:(NSUUID *)identifier completion:(void (^)(BOOL))completion {
    MMWebExtensions *profile = [[self alloc] initWithIdentifier:identifier store:WKWebsiteDataStore.nonPersistentDataStore];
    [profile removeData:nil completion:^{
        [profile invalidate];
        NSURL *folder = profile.directory;
        NSFileManager *fm = NSFileManager.defaultManager;
        completion(![fm fileExistsAtPath:folder.path] || [fm removeItemAtURL:folder error:nil]);
    }];
}
@end

#if TARGET_OS_OSX
// Rust retains this object for exactly one native partition.
bool mm_extensions_available(void) {
    if (@available(macOS 15.4, *)) return true;
    return false;
}
void *mm_extensions_new(const unsigned char *uuid, const char *proxy) {
    if (@available(macOS 15.4, *)) {
        NSUUID *identifier = [[NSUUID alloc] initWithUUIDBytes:uuid];
        WKWebsiteDataStore *store = [WKWebsiteDataStore dataStoreForIdentifier:identifier];
        if (!MMSetWebStoreProxy(store, proxy)) return NULL;
        return (__bridge_retained void *)[[MMWebExtensions alloc] initWithIdentifier:identifier store:store];
    }
    return NULL;
}
void mm_extensions_release(void *handle) {
    if (@available(macOS 15.4, *)) {
        MMWebExtensions *profile = (__bridge_transfer MMWebExtensions *)handle;
        [profile invalidate];
    }
}
void mm_extensions_erase(const unsigned char *uuid, void *token, void (*complete)(void *, bool)) {
    if (@available(macOS 15.4, *)) {
        [MMWebExtensions erase:[[NSUUID alloc] initWithUUIDBytes:uuid] completion:^(BOOL ok) { complete(token, ok); }];
    } else complete(token, true);
}
void mm_extensions_configure(void *handle, WKWebViewConfiguration *config) {
    if (@available(macOS 15.4, *)) [(__bridge MMWebExtensions *)handle configure:config];
}
void mm_extensions_view(void *handle, WKWebView *view, int change) {
    if (@available(macOS 15.4, *)) {
        MMWebExtensions *profile = (__bridge MMWebExtensions *)handle;
        if (change == 0) [profile attach:view];
        else if (change == 1) [profile activate:view];
        else [profile detach:view];
    }
}
void mm_extensions_request(void *handle, NSWindow *window, WKWebView *view, const char *kind, const char *identifier, const char *labels,
                           void *token, void (*reply)(void *, const char *, const char *)) {
    if (@available(macOS 15.4, *)) {
        MMWebExtensions *manager = (__bridge MMWebExtensions *)handle;
        NSData *bytes = [@(labels) dataUsingEncoding:NSUTF8StringEncoding];
        manager.localizedLabels = [NSJSONSerialization JSONObjectWithData:bytes options:0 error:nil] ?: @{};
        [manager request:@(kind) identifier:@(identifier) view:view presenter:window
            completion:^(NSDictionary *result, NSString *failure) {
                NSData *json = result ? [NSJSONSerialization dataWithJSONObject:result options:0 error:nil] : nil;
                NSString *response = json ? [[NSString alloc] initWithData:json encoding:NSUTF8StringEncoding] : nil;
                reply(token, response.UTF8String, failure.UTF8String);
            }];
    } else reply(token, NULL, "Extensions unavailable");
}
#endif
