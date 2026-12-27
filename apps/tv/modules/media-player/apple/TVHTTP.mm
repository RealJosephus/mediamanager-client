#import "TVHTTP.h"
#import <React/RCTHTTPRequestHandler.h>

// Expo exposes this Objective-C customization hook from its Swift target.
// Its generated Swift header cannot be imported from a module Expo loads.
@interface EXFetchCustomExtension : NSObject
+ (void)setCustomURLSessionConfigurationProvider:(NSURLSessionConfigurationProvider)provider;
@end

void TVInstallHTTPProvider(NSURLSessionConfigurationProvider provider) {
    RCTSetCustomNSURLSessionConfigurationProvider(provider);
    [EXFetchCustomExtension setCustomURLSessionConfigurationProvider:provider];
}
