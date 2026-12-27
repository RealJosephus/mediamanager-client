#pragma once

#include <libavutil/hwcontext_videotoolbox.h>
#include "common/msg.h"
#include "options/m_config_core.h"
#include "options/options.h"
#include "sub/draw_bmp.h"
#include "video/mp_image_pool.h"
#include "video/sws_utils.h"

struct sample_pixels {
    CVPixelBufferPoolRef pool;
    OSType format;
    int width, height;
    struct mp_image_pool *scratch;
    struct mp_sws_context *bar_scaler;
    struct mp_draw_sub_cache *subtitles;
    struct m_config_cache *options;
};

// AVFoundation can retain a pixel buffer beyond the lifetime of the AVFrame
// that supplied the pixels. Only CoreVideo knows when that buffer is reusable.
static bool ensure_sample_pool(struct sample_pixels *state, const AVFrame *src, OSType format)
{
    if (!format || av_map_videotoolbox_format_to_pixfmt(format) != src->format) return false;
    if (state->pool && state->width == src->width && state->height == src->height &&
        state->format == format) return true;
    @autoreleasepool {
        NSDictionary *attributes = @{
            (id)kCVPixelBufferPixelFormatTypeKey: @(format),
            (id)kCVPixelBufferWidthKey: @(src->width),
            (id)kCVPixelBufferHeightKey: @(src->height),
            (id)kCVPixelBufferIOSurfacePropertiesKey: @{},
        };
        CVPixelBufferPoolRef pool = NULL;
        if (CVPixelBufferPoolCreate(NULL, NULL, (CFDictionaryRef)attributes, &pool) != kCVReturnSuccess)
            return false;
        if (state->pool) CVPixelBufferPoolRelease(state->pool);
        state->pool = pool;
        state->width = src->width;
        state->height = src->height;
        state->format = format;
    }
    return true;
}

// mpv's software subtitle blender needs premultiplied BGRA. The decoder
// retains the original frame for paused redraws, so only change private pixels.
static void premultiply_bgra(uint8_t *base, ptrdiff_t stride, int width, int height,
                             enum pl_alpha_mode mode)
{
    if (mode == PL_ALPHA_PREMULTIPLIED) return;
    for (int y = 0; y < height; y++) {
        uint8_t *pixel = base + y * stride;
        for (int x = 0; x < width; x++, pixel += 4) {
            if (mode == PL_ALPHA_NONE) pixel[3] = 255;
            if (pixel[3] == 255) continue;
            for (int c = 0; c < 3; c++)
                pixel[c] = (pixel[c] * pixel[3] + 127) / 255;
        }
    }
}

static CMSampleBufferRef upload_sample(struct sample_pixels *state, const AVFrame *src,
                                       enum pl_alpha_mode alpha, CVPixelBufferRef original,
                                       CMTime pts, CMTime duration)
{
    OSType format = original ? CVPixelBufferGetPixelFormatType(original)
        : av_map_videotoolbox_format_from_pixfmt2(src->format,
            src->format == AV_PIX_FMT_BGRA || src->color_range == AVCOL_RANGE_JPEG);
    CVPixelBufferRef buffer = NULL;
    if (!ensure_sample_pool(state, src, format) ||
        CVPixelBufferPoolCreatePixelBuffer(NULL, state->pool, &buffer) != kCVReturnSuccess)
        return NULL;

    CMSampleBufferRef sample = NULL;
    if (CVPixelBufferLockBaseAddress(buffer, 0) == kCVReturnSuccess) {
        AVFrame dst = {.format = src->format, .width = src->width, .height = src->height};
        size_t planes = CVPixelBufferGetPlaneCount(buffer);
        if (!planes) {
            dst.data[0] = CVPixelBufferGetBaseAddress(buffer);
            dst.linesize[0] = CVPixelBufferGetBytesPerRow(buffer);
        }
        for (size_t n = 0; n < planes && n < AV_NUM_DATA_POINTERS; n++) {
            dst.data[n] = CVPixelBufferGetBaseAddressOfPlane(buffer, n);
            dst.linesize[n] = CVPixelBufferGetBytesPerRowOfPlane(buffer, n);
        }
        int copied = av_frame_copy(&dst, src);
        if (copied >= 0 && format == kCVPixelFormatType_32BGRA)
            premultiply_bgra(dst.data[0], dst.linesize[0], dst.width, dst.height, alpha);
        CVPixelBufferUnlockBaseAddress(buffer, 0);
        // Restore color, chroma and pixel aspect metadata for each frame,
        // including decoder-specific HDR attachments on a captioned picture.
        CVBufferRemoveAllAttachments(buffer);
        if (copied >= 0 && av_vt_pixbuf_set_attachments(NULL, buffer, src) >= 0) {
            if (original) CVBufferPropagateAttachments(original, buffer);
            if (format == kCVPixelFormatType_32BGRA) {
                CVBufferSetAttachment(buffer, kCVImageBufferAlphaChannelModeKey,
                    kCVImageBufferAlphaChannelMode_PremultipliedAlpha, kCVAttachmentMode_ShouldPropagate);
            }
            sample = MMImageSample(buffer, pts, duration);
        }
    }
    CVPixelBufferRelease(buffer);
    return sample;
}

// The system window sees just one full-size sample. Reserve the same quarter
// as gpu-next without changing its pixel aspect, color metadata or clock.
static bool reserve_sample_bar(struct vo *vo, struct sample_pixels *state,
                               struct mp_image **picture)
{
    struct mp_image *src = *picture;
    int ax = src->fmt.align_x, ay = src->fmt.align_y;
    int w = src->w * 3 / 4 / ax * ax, h = src->h * 3 / 4 / ay * ay;
    int x0 = (src->w - w) / 2 / ax * ax;
    if (!w || !h) return false;
    struct mp_image *canvas = mp_image_pool_get(state->scratch, src->imgfmt, src->w, src->h);
    if (!canvas) return false;
    mp_image_copy_attributes(canvas, src);
    struct mp_image area = *canvas;
    mp_image_crop(&area, x0, 0, x0 + w, h);
    if (!state->bar_scaler) state->bar_scaler = mp_sws_alloc(vo);
    if (mp_sws_scale(state->bar_scaler, &area, src) < 0) {
        mp_image_unrefp(&canvas);
        return false;
    }
    mp_image_clear_rc_inv(canvas, (struct mp_rect){x0, 0, x0 + w, h});
    if (canvas->imgfmt == IMGFMT_BGRA) {
        for (int y = 0; y < canvas->h; y++) {
            uint8_t *row = canvas->planes[0] + y * canvas->stride[0];
            for (int x = 0; x < x0; x++) row[x * 4 + 3] = 255;
            for (int x = y < h ? x0 + w : x0; x < canvas->w; x++) row[x * 4 + 3] = 255;
        }
    }
    mp_image_unrefp(picture);
    *picture = canvas;
    return true;
}

static CMSampleBufferRef apple_sample(struct vo *vo, struct sample_pixels *state,
                                      struct mp_image *image, CMTime pts, CMTime duration)
{
    struct sub_bitmap_list *subs = osd_render(vo->osd, osd_res_from_image_params(&image->params),
        image->pts, OSD_DRAW_SUB_ONLY, mp_draw_sub_formats);
    CVPixelBufferRef original = image->imgfmt == IMGFMT_VIDEOTOOLBOX
        ? (CVPixelBufferRef)image->planes[3] : NULL;
    if (original && !subs->num_items && !subs->subtitle_bar) {
        talloc_free(subs);
        return MMImageSample(original, pts, duration);
    }

    // The PiP system window receives only the sample, never the app's
    // overlay views. Composite the active mpv subtitle into a private image.
    struct mp_image *copy = NULL;
    if (subs->num_items || subs->subtitle_bar) {
        if (!state->scratch) state->scratch = mp_image_pool_new(vo);
        if (!state->subtitles) state->subtitles = mp_draw_sub_alloc(vo, vo->global);
        copy = original ? mp_image_hw_download(image, state->scratch)
                        : mp_image_pool_new_copy(state->scratch, image);
        if (copy && copy->imgfmt == IMGFMT_BGRA) {
            enum pl_alpha_mode alpha = copy->params.repr.alpha;
            if (original) {
                CFTypeRef tag = CVBufferCopyAttachment(original, kCVImageBufferAlphaChannelModeKey, NULL);
                if (tag && CFEqual(tag, kCVImageBufferAlphaChannelMode_PremultipliedAlpha))
                    alpha = PL_ALPHA_PREMULTIPLIED;
                if (tag) CFRelease(tag);
            }
            premultiply_bgra(copy->planes[0], copy->stride[0], copy->w, copy->h, alpha);
            copy->params.repr.alpha = PL_ALPHA_PREMULTIPLIED;
        }
        if (!copy || (subs->subtitle_bar && !reserve_sample_bar(vo, state, &copy)) ||
            (subs->num_items && !mp_draw_sub_bitmaps(state->subtitles, copy, subs))) {
            MP_ERR(vo, "Cannot composite sample buffer subtitles.\n");
            mp_image_unrefp(&copy);
            talloc_free(subs);
            return NULL;
        }
        image = copy;
    }
    talloc_free(subs);
    AVFrame *src = mp_image_to_av_frame(image);
    CMSampleBufferRef sample = src
        ? upload_sample(state, src, image->params.repr.alpha, original, pts, duration) : NULL;
    av_frame_free(&src);
    mp_image_unrefp(&copy);
    if (!sample) MP_ERR(vo, "Cannot upload the decoded picture to CoreVideo.\n");
    return sample;
}
