#import <WebKit/WebKit.h>
#import <Security/Security.h>
#import <objc/runtime.h>

// Preserve Wry's navigation, downloads and web-process callbacks. Only server
// trust challenges are intercepted, and valid chains keep system handling.
typedef void (^MMTrustReply)(NSURLSessionAuthChallengeDisposition, NSURLCredential *);
typedef void (*MMChallenge)(void *, const char *, int, int, void *);

@interface MMTrustDelegate : NSObject <WKNavigationDelegate>
@property(nonatomic, strong) id<WKNavigationDelegate> original;
@property(nonatomic) void *context;
@property(nonatomic) MMChallenge ask;
@property(nonatomic) void (*releaseContext)(void *);
@end

@implementation MMTrustDelegate
- (BOOL)respondsToSelector:(SEL)selector {
    return [super respondsToSelector:selector] || [self.original respondsToSelector:selector];
}
- (id)forwardingTargetForSelector:(SEL)selector {
    return [self.original respondsToSelector:selector] ? self.original : [super forwardingTargetForSelector:selector];
}
- (void)dealloc {
    if (_releaseContext) _releaseContext(_context);
}
- (void)webView:(WKWebView *)webView didReceiveAuthenticationChallenge:(NSURLAuthenticationChallenge *)challenge
   completionHandler:(MMTrustReply)reply {
    NSURLProtectionSpace *space = challenge.protectionSpace;
    if (![space.authenticationMethod isEqualToString:NSURLAuthenticationMethodServerTrust] || !space.serverTrust) {
        if ([self.original respondsToSelector:_cmd]) {
            [self.original webView:webView didReceiveAuthenticationChallenge:challenge completionHandler:reply];
        } else {
            reply(NSURLSessionAuthChallengePerformDefaultHandling, nil);
        }
        return;
    }
    CFErrorRef failure = NULL;
    if (SecTrustEvaluateWithError(space.serverTrust, &failure)) {
        reply(NSURLSessionAuthChallengePerformDefaultHandling, nil);
        return;
    }
    NSInteger code = failure ? CFErrorGetCode(failure) : 0;
    if (failure) CFRelease(failure);
    void (^finish)(BOOL) = ^(BOOL allow) {
        if (allow) reply(NSURLSessionAuthChallengeUseCredential, [NSURLCredential credentialForTrust:space.serverTrust]);
        else reply(NSURLSessionAuthChallengeCancelAuthenticationChallenge, nil);
    };
    int reason = code == errSecCertificateExpired ? 1 : code == errSecCertificateNotValidYet ? 2 :
        code == errSecHostNameMismatch ? 3 : code == errSecCertificateRevoked ? 4 : 0;
    self.ask(self.context, space.host.UTF8String, (int)space.port, reason, (__bridge_retained void *)[finish copy]);
}
@end

static const char mmTrustKey;
void mm_install_trust(WKWebView *view, void *context, MMChallenge ask, void (*release)(void *)) {
    MMTrustDelegate *delegate = [MMTrustDelegate new];
    delegate.original = view.navigationDelegate;
    delegate.context = context;
    delegate.ask = ask;
    delegate.releaseContext = release;
    objc_setAssociatedObject(view, &mmTrustKey, delegate, OBJC_ASSOCIATION_RETAIN_NONATOMIC);
    view.navigationDelegate = delegate;
}
void mm_finish_trust(void *block, bool allow) {
    void (^finish)(BOOL) = CFBridgingRelease(block);
    finish(allow);
}
