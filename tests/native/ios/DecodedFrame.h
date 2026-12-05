#pragma once

#include <CoreMedia/CoreMedia.h>
#if MM_LIBMPV
#include "../../../apps/tauri/mobile/ios/Bridge/MMMetalPlayer.h"
#endif

CMSampleBufferRef _Nullable MMDecodeFixtureFrame(const char * _Nonnull path) CF_RETURNS_RETAINED;
