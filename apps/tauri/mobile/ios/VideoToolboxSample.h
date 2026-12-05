#pragma once

#include <CoreMedia/CoreMedia.h>
#include <libavutil/frame.h>

CMSampleBufferRef _Nullable MMCreateVideoToolboxSample(const AVFrame * _Nonnull frame, AVRational timeBase)
    CF_RETURNS_RETAINED;
