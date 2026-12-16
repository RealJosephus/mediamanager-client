#import <AppKit/AppKit.h>
#import <WebKit/WebKit.h>
#import <objc/runtime.h>

typedef bool (*MMShortcut)(void *, const char *, bool, bool, bool);
typedef void (*MMReleaseShortcut)(void *);

@interface MMShortcutMonitor : NSObject
@property(nonatomic, strong) id token;
@property(nonatomic, assign) void *context;
@property(nonatomic, assign) MMReleaseShortcut releaseContext;
@end

@implementation MMShortcutMonitor
- (void)dealloc {
    if (_token) [NSEvent removeMonitor:_token];
    _releaseContext(_context);
}
@end

static const char shortcutKey;

void mm_browser_shortcuts(const void *view, void *context, MMShortcut dispatch, MMReleaseShortcut release) {
    WKWebView *web = (__bridge WKWebView *)view;
    __weak WKWebView *weakWeb = web;
    MMShortcutMonitor *monitor = [MMShortcutMonitor new];
    monitor.context = context;
    monitor.releaseContext = release;
    monitor.token = [NSEvent addLocalMonitorForEventsMatchingMask:NSEventMaskKeyDown handler:^NSEvent *(NSEvent *event) {
        WKWebView *current = weakWeb;
        if (!current || !current.window || event.window != current.window || current.hiddenOrHasHiddenAncestor) return event;
        NSResponder *responder = event.window.firstResponder;
        if (![responder isKindOfClass:NSView.class] || ![(NSView *)responder isDescendantOf:current]) return event;

        NSEventModifierFlags flags = event.modifierFlags;
        bool command = (flags & NSEventModifierFlagCommand) != 0;
        bool shift = (flags & NSEventModifierFlagShift) != 0;
        bool control = (flags & NSEventModifierFlagControl) != 0;
        if (flags & NSEventModifierFlagOption) {
            if (command && !control && !shift && [event.charactersIgnoringModifiers.lowercaseString isEqualToString:@"i"]
                && dispatch(context, "F12", false, false, event.isARepeat)) return nil;
            return event;
        }
        if (control && (command || event.keyCode != 48)) return event;
        const char *key;
        switch (event.keyCode) {
            case 99: key = "F3"; break;
            case 96: key = "F5"; break;
            case 97: key = "F6"; break;
            case 111: key = "F12"; break;
            case 48: key = "Tab"; break;
            case 116: key = "PageUp"; break;
            case 121: key = "PageDown"; break;
            case 117: key = "Delete"; break;
            default:
                if (!command) return event;
                return dispatch(context, event.charactersIgnoringModifiers.lowercaseString.UTF8String ?: "",
                                true, shift, event.isARepeat) ? nil : event;
        }
        return dispatch(context, key, command || control, shift, event.isARepeat) ? nil : event;
    }];
    objc_setAssociatedObject(web, &shortcutKey, monitor, OBJC_ASSOCIATION_RETAIN_NONATOMIC);
}
