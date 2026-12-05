#include "VideoToolboxSample.h"
#include "../../ios/ImageSample.h"
#include <libavutil/avutil.h>
#include <libavutil/pixfmt.h>

CMSampleBufferRef MMCreateVideoToolboxSample(const AVFrame *frame, AVRational timeBase) {
    if (frame->format != AV_PIX_FMT_VIDEOTOOLBOX || !frame->data[3] || timeBase.num <= 0 || timeBase.den <= 0)
        return NULL;
    int64_t pts = frame->best_effort_timestamp != AV_NOPTS_VALUE ? frame->best_effort_timestamp : frame->pts;
    if (pts == AV_NOPTS_VALUE) return NULL;

    CMTime duration = frame->duration > 0 ? CMTimeMultiply(CMTimeMake(frame->duration, timeBase.den), timeBase.num) : kCMTimeInvalid;
    return MMImageSample((CVImageBufferRef)frame->data[3], CMTimeMultiply(CMTimeMake(pts, timeBase.den), timeBase.num), duration);
}
