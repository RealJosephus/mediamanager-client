#pragma once

#include <CoreMedia/CoreMedia.h>

static inline CMSampleBufferRef MMImageSample(CVImageBufferRef image, CMTime pts, CMTime duration)
{
    if (!image || !CMTIME_IS_NUMERIC(pts)) return NULL;
    CMVideoFormatDescriptionRef format = NULL;
    if (CMVideoFormatDescriptionCreateForImageBuffer(NULL, image, &format) != noErr) return NULL;
    const CMSampleTimingInfo timing = {duration, pts, kCMTimeInvalid};
    CMSampleBufferRef sample = NULL;
    OSStatus status = CMSampleBufferCreateReadyWithImageBuffer(NULL, image, format, &timing, &sample);
    CFRelease(format);
    return status == noErr ? sample : NULL;
}
