#pragma once

#import <WebKit/WebKit.h>
#include <stdbool.h>

FOUNDATION_EXPORT bool mm_web_proxy_supported(void);

// Main thread only. A null store refreshes the enrolled profiles, a null
// endpoint restores system networking. Never pass upstream proxy credentials.
FOUNDATION_EXPORT bool MMSetWebStoreProxy(WKWebsiteDataStore * _Nullable store,
                                            const char * _Nullable endpoint);
