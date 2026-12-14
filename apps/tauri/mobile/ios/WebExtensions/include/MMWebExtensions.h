#import <WebKit/WebKit.h>

NS_ASSUME_NONNULL_BEGIN

// A single native profile owns the extension controller and its data store.
API_AVAILABLE(macos(15.4), ios(18.4))
@interface MMWebExtensions : NSObject
@property (nonatomic, copy) NSDictionary<NSString *, NSString *> *localizedLabels;
- (instancetype)initWithIdentifier:(NSUUID *)identifier store:(WKWebsiteDataStore *)store;
- (void)configure:(WKWebViewConfiguration *)config;
- (void)attach:(WKWebView *)view;
- (void)activate:(WKWebView *)view;
- (void)detach:(WKWebView *)view;
- (void)request:(NSString *)kind identifier:(nullable NSString *)identifier view:(nullable WKWebView *)view
      presenter:(nullable id)presenter completion:(void (^)(NSDictionary<NSString *, id> * _Nullable, NSString * _Nullable))completion;
- (void)invalidate;
+ (void)erase:(NSUUID *)identifier completion:(void (^)(BOOL))completion;
@end

NS_ASSUME_NONNULL_END
