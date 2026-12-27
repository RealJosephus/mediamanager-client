#pragma once

#include <CoreMedia/CoreMedia.h>
#ifdef __OBJC__
#import "../../../apps/tauri/mobile/ios/WebExtensions/include/MMWebProxy.h"
#endif
#if MM_LIBMPV
#include "../../../apps/tauri/mobile/ios/Bridge/MMMetalPlayer.h"
#endif

CMSampleBufferRef _Nullable MMDecodeFixtureFrame(const char * _Nonnull path) CF_RETURNS_RETAINED;
