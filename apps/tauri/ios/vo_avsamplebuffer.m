#import <AVFoundation/AVFoundation.h>
#include <math.h>
#include <libavutil/hwcontext.h>
#include "common/common.h"
#include "options/m_option.h"
#include "video/hwdec.h"
#include "video/mp_image.h"
#include "vo.h"
#include "ImageSample.h"

struct priv {
    int64_t layer_id;
    AVSampleBufferDisplayLayer *layer;
    CMTimebaseRef clock;
    struct mp_hwdec_ctx hwctx;
    CMSampleBufferRef pending;
    bool anchored, paused;
};

static int preinit(struct vo *vo)
{
    struct priv *p = vo->priv;
    AVSampleBufferDisplayLayer *layer = (AVSampleBufferDisplayLayer *)(intptr_t)p->layer_id;
    if (!layer) return -1;
    CMTimebaseRef timebase = layer.controlTimebase;
    if (!timebase) return -1;
    if (av_hwdevice_ctx_create(&p->hwctx.av_device_ref, AV_HWDEVICE_TYPE_VIDEOTOOLBOX, NULL, NULL, 0) < 0)
        return -1;
    p->layer = [layer retain];
    p->clock = (CMTimebaseRef)CFRetain(timebase);
    p->paused = CMTimebaseGetRate(p->clock) == 0;
    p->hwctx.driver_name = "avsamplebuffer";
    p->hwctx.hw_imgfmt = IMGFMT_VIDEOTOOLBOX;
    vo->hwdec_devs = hwdec_devices_create();
    hwdec_devices_add(vo->hwdec_devs, &p->hwctx);
    return 0;
}

static void discard_pending(struct priv *p)
{
    if (p->pending) CFRelease(p->pending);
    p->pending = NULL;
}

static bool draw_frame(struct vo *vo, struct vo_frame *frame)
{
    struct priv *p = vo->priv;
    struct mp_image *image = frame->current;
    discard_pending(p);
    if (!image || frame->repeat || image->imgfmt != IMGFMT_VIDEOTOOLBOX || image->pts == MP_NOPTS_VALUE)
        return VO_TRUE;
    const CMTime pts = CMTimeMakeWithSeconds(image->pts, 1000000);
    const CMTime duration = image->pkt_duration > 0 ? CMTimeMakeWithSeconds(image->pkt_duration, 1000000) : kCMTimeInvalid;
    p->pending = MMImageSample((CVImageBufferRef)image->planes[3], pts, duration);
    return p->pending != NULL;
}

static void flip_page(struct vo *vo)
{
    struct priv *p = vo->priv;
    if (!p->pending) return;
    @autoreleasepool {
        if (p->layer.status == AVQueuedSampleBufferRenderingStatusFailed || p->layer.requiresFlushToResumeDecoding) {
            [p->layer flush];
            p->anchored = false;
        }
        CMTime pts = CMSampleBufferGetPresentationTimeStamp(p->pending);
        double error = CMTimeGetSeconds(CMTimeSubtract(pts, CMTimebaseGetTime(p->clock)));
        if (!p->anchored || p->paused || fabs(error) > 0.05) {
            CMTimebaseSetTime(p->clock, pts);
            CMTimebaseSetRate(p->clock, p->paused ? 0 : 1);
            p->anchored = true;
        }
        // mpv calls flip_page at the movie's presentation deadline, including paused seeks.
        CFArrayRef attachments = CMSampleBufferGetSampleAttachmentsArray(p->pending, true);
        if (attachments && CFArrayGetCount(attachments) > 0) {
            CFMutableDictionaryRef dict = (CFMutableDictionaryRef)CFArrayGetValueAtIndex(attachments, 0);
            if (dict) {
                CFDictionarySetValue(dict, kCMSampleAttachmentKey_DisplayImmediately, kCFBooleanTrue);
            }
        }
        if (!p->layer.readyForMoreMediaData && p->paused) [p->layer flush];
        if (p->layer.readyForMoreMediaData) [p->layer enqueueSampleBuffer:p->pending];
    }
    discard_pending(p);
}

static int query_format(struct vo *vo, int format) { return format == IMGFMT_VIDEOTOOLBOX; }
static int reconfig(struct vo *vo, struct mp_image_params *params) { return 0; }

static int control(struct vo *vo, uint32_t request, void *data)
{
    struct priv *p = vo->priv;
    switch (request) {
    case VOCTRL_RESET:
        discard_pending(p);
        [p->layer flush];
        p->anchored = false;
        return VO_TRUE;
    case VOCTRL_PAUSE:
    case VOCTRL_RESUME:
        p->paused = request == VOCTRL_PAUSE;
        CMTimebaseSetRate(p->clock, p->paused ? 0 : 1);
        return VO_TRUE;
    default:
        return VO_NOTIMPL;
    }
}

static void uninit(struct vo *vo)
{
    struct priv *p = vo->priv;
    discard_pending(p);
    [p->layer flushAndRemoveImage];
    hwdec_devices_remove(vo->hwdec_devs, &p->hwctx);
    hwdec_devices_destroy(vo->hwdec_devs);
    av_buffer_unref(&p->hwctx.av_device_ref);
    CFRelease(p->clock);
    [p->layer release];
}

#define OPT_BASE_STRUCT struct priv
const struct vo_driver video_out_avsamplebuffer = {
    .description = "Apple VideoToolbox sample buffer display layer",
    .name = "avsamplebuffer",
    .preinit = preinit,
    .query_format = query_format,
    .reconfig = reconfig,
    .control = control,
    .draw_frame = draw_frame,
    .flip_page = flip_page,
    .uninit = uninit,
    .priv_size = sizeof(struct priv),
    .options = (const struct m_option[]) {{"layer", OPT_INT64(layer_id)}, {0}},
    .options_prefix = "vo-avsamplebuffer",
};
