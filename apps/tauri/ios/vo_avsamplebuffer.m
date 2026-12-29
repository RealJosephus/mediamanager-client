#import <AVFoundation/AVFoundation.h>
#include <math.h>
#include <libavutil/hwcontext.h>
#include "common/common.h"
#include "options/m_option.h"
#include "video/hwdec.h"
#include "video/mp_image.h"
#include "vo.h"
#include "ImageSample.h"
#include "SamplePixels.h"

struct priv {
    int64_t layer_id;
    AVSampleBufferDisplayLayer *layer;
    id<AVQueuedSampleBufferRendering> renderer;
    CMTimebaseRef clock;
    struct mp_hwdec_ctx hwctx;
    CMSampleBufferRef pending;
    bool anchored, paused;
    struct sample_pixels pixels;
};

static double playback_rate(struct priv *p)
{
    if (p->paused) return 0;
    m_config_cache_update(p->pixels.options);
    const struct MPOpts *options = p->pixels.options->opts;
    return options->playback_speed;
}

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
    // Keep all queue operations on the same renderer for this output. mpv
    // submits frames off the UI thread, including redraws while paused.
    if (@available(macOS 14.0, iOS 17.0, tvOS 17.0, *))
        p->renderer = [layer.sampleBufferRenderer retain];
    else
        p->renderer = [layer retain];
    p->clock = (CMTimebaseRef)CFRetain(timebase);
    p->paused = CMTimebaseGetRate(p->clock) == 0;
    p->pixels.options = m_config_cache_alloc(vo, vo->global, &mp_opt_root);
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
    if (!image || (frame->repeat && !frame->redraw) || image->pts == MP_NOPTS_VALUE)
        return VO_TRUE;
    const CMTime pts = CMTimeMakeWithSeconds(image->pts, 1000000);
    const CMTime duration = image->pkt_duration > 0 ? CMTimeMakeWithSeconds(image->pkt_duration, 1000000) : kCMTimeInvalid;
    p->pending = apple_sample(vo, &p->pixels, image, pts, duration);
    return p->pending != NULL;
}

static bool needs_flush(struct priv *p)
{
    if (@available(macOS 14.0, iOS 17.0, tvOS 17.0, *)) {
        AVSampleBufferVideoRenderer *renderer = (AVSampleBufferVideoRenderer *)p->renderer;
        return renderer.status == AVQueuedSampleBufferRenderingStatusFailed || renderer.requiresFlushToResumeDecoding;
    }
    AVSampleBufferDisplayLayer *layer = (AVSampleBufferDisplayLayer *)p->renderer;
    return layer.status == AVQueuedSampleBufferRenderingStatusFailed || layer.requiresFlushToResumeDecoding;
}

static void flip_page(struct vo *vo)
{
    struct priv *p = vo->priv;
    if (!p->pending) return;
    @autoreleasepool {
        // Paused redraws replace the picture at the same timestamp. Keep the
        // displayed image, but discard any earlier edits still in the queue.
        if ((p->paused && p->anchored) || needs_flush(p)) {
            [p->renderer flush];
            p->anchored = false;
        }
        CMTime pts = CMSampleBufferGetPresentationTimeStamp(p->pending);
        double error = CMTimeGetSeconds(CMTimeSubtract(pts, CMTimebaseGetTime(p->clock)));
        double rate = playback_rate(p);
        if (!p->anchored || p->paused || fabs(error) > 0.05 || CMTimebaseGetRate(p->clock) != rate) {
            CMTimebaseSetTime(p->clock, pts);
            CMTimebaseSetRate(p->clock, rate);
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
        // Readiness can stay false asynchronously after a flush. A paused
        // final frame has no successor to repair a dropped subtitle update.
        if (p->paused || p->renderer.readyForMoreMediaData)
            [p->renderer enqueueSampleBuffer:p->pending];
    }
    discard_pending(p);
}

static int query_format(struct vo *vo, int format)
{
    // mpv's format negotiation converts planar software frames to the
    // CoreVideo layout before delivery, preserving ten-bit YUV.
    if (format == IMGFMT_NV12 || format == IMGFMT_P010 || format == IMGFMT_BGRA)
        return 1;
    return format == IMGFMT_VIDEOTOOLBOX;
}
static int reconfig(struct vo *vo, struct mp_image_params *params) { return 0; }

static int control(struct vo *vo, uint32_t request, void *data)
{
    struct priv *p = vo->priv;
    switch (request) {
    case VOCTRL_RESET:
        discard_pending(p);
        [p->renderer flush];
        p->anchored = false;
        return VO_TRUE;
    case VOCTRL_PAUSE:
    case VOCTRL_RESUME:
        p->paused = request == VOCTRL_PAUSE;
        CMTimebaseSetRate(p->clock, playback_rate(p));
        return VO_TRUE;
    default:
        return VO_NOTIMPL;
    }
}

static void uninit(struct vo *vo)
{
    struct priv *p = vo->priv;
    discard_pending(p);
    if (@available(macOS 14.0, iOS 17.0, tvOS 17.0, *))
        [(AVSampleBufferVideoRenderer *)p->renderer flushWithRemovalOfDisplayedImage:YES completionHandler:nil];
    else
        [(AVSampleBufferDisplayLayer *)p->renderer flushAndRemoveImage];
    hwdec_devices_remove(vo->hwdec_devs, &p->hwctx);
    hwdec_devices_destroy(vo->hwdec_devs);
    if (p->pixels.pool) CVPixelBufferPoolRelease(p->pixels.pool);
    av_buffer_unref(&p->hwctx.av_device_ref);
    CFRelease(p->clock);
    [p->renderer release];
    [p->layer release];
}

#define OPT_BASE_STRUCT struct priv
const struct vo_driver video_out_avsamplebuffer = {
    .description = "Apple sample buffer display layer",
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
