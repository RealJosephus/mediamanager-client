#pragma once

#include <libavutil/hwcontext_videotoolbox.h>
#include "common/msg.h"
#include "options/m_config_core.h"
#include "options/options.h"
#include "sub/draw_bmp.h"
#include "video/fmt-conversion.h"
#include "video/mp_image_pool.h"

struct sample_pixels {
    AVBufferRef *frames;
    struct mp_image_pool *scratch;
    struct mp_draw_sub_cache *subtitles;
    struct m_config_cache *options;
};

// FFmpeg owns the CVPixelBufferPool and copies the frame's aspect ratio,
// primaries, transfer function, matrix and chroma location at upload time.
// Full and limited YUV ranges require distinct CoreVideo pixel formats.
static bool ensure_sample_pool(struct sample_pixels *state, AVBufferRef *device,
                               struct mp_image *image)
{
    enum AVPixelFormat format = imgfmt2pixfmt(image->imgfmt);
    enum AVColorRange range = image->params.repr.levels == PL_COLOR_LEVELS_FULL
        ? AVCOL_RANGE_JPEG : AVCOL_RANGE_MPEG;
    if (state->frames) {
        AVHWFramesContext *pool = (void *)state->frames->data;
        AVVTFramesContext *vt = pool->hwctx;
        if (pool->width == image->w && pool->height == image->h &&
            pool->sw_format == format && vt->color_range == range)
            return true;
        av_buffer_unref(&state->frames);
    }
    state->frames = av_hwframe_ctx_alloc(device);
    if (!state->frames) return false;
    AVHWFramesContext *pool = (void *)state->frames->data;
    pool->format = AV_PIX_FMT_VIDEOTOOLBOX;
    pool->sw_format = format;
    pool->width = image->w;
    pool->height = image->h;
    AVVTFramesContext *vt = pool->hwctx;
    vt->color_range = range;
    if (av_hwframe_ctx_init(state->frames) >= 0) return true;
    av_buffer_unref(&state->frames);
    return false;
}

static CMSampleBufferRef desktop_sample(struct vo *vo, struct sample_pixels *state,
                                         AVBufferRef *device, struct mp_image *image,
                                         CMTime pts, CMTime duration)
{
    struct sub_bitmap_list *subs = osd_render(vo->osd, osd_res_from_image_params(&image->params),
        image->pts, OSD_DRAW_SUB_ONLY, mp_draw_sub_formats);
    bool native = image->imgfmt == IMGFMT_VIDEOTOOLBOX;
    if (native && !subs->num_items) {
        talloc_free(subs);
        return MMImageSample((CVImageBufferRef)image->planes[3], pts, duration);
    }

    // The PiP system window receives only the sample, never the app's
    // overlay views. Composite the active mpv subtitle into a private image.
    struct mp_image *copy = NULL;
    if (subs->num_items) {
        if (!state->scratch) state->scratch = mp_image_pool_new(vo);
        if (!state->subtitles) state->subtitles = mp_draw_sub_alloc(vo, vo->global);
        copy = native ? mp_image_hw_download(image, state->scratch)
                      : mp_image_pool_new_copy(state->scratch, image);
        if (!copy || !mp_draw_sub_bitmaps(state->subtitles, copy, subs)) {
            MP_ERR(vo, "Cannot composite sample buffer subtitles.\n");
            mp_image_unrefp(&copy);
            talloc_free(subs);
            return NULL;
        }
        image = copy;
    }
    talloc_free(subs);
    struct mp_image *uploaded = ensure_sample_pool(state, device, image)
        ? mp_av_pool_image_hw_upload(state->frames, image) : NULL;
    mp_image_unrefp(&copy);
    if (!uploaded) {
        MP_ERR(vo, "Cannot upload the decoded picture to CoreVideo.\n");
        return NULL;
    }
    CMSampleBufferRef sample = MMImageSample((CVImageBufferRef)uploaded->planes[3], pts, duration);
    mp_image_unrefp(&uploaded);
    return sample;
}
