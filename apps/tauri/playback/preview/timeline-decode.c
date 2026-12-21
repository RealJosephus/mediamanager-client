// SPDX-License-Identifier: GPL-3.0-or-later
#include <math.h>
#include <string.h>

#include <libavutil/base64.h>
#include <libavutil/pixdesc.h>
#include <libswscale/swscale.h>

#include "common/common.h"
#include "misc/thread_tools.h"
#include "timeline-decode.h"

// Work entirely on the command worker. No video output, render context,
// hardware surface or decoder belonging to the playing movie is accessed.
static AVFrame *rgb_frame(int width, int height)
{
    AVFrame *frame = av_frame_alloc();
    if (frame) {
        frame->width = width;
        frame->height = height;
        frame->format = AV_PIX_FMT_RGB24;
        if (av_frame_get_buffer(frame, 32) < 0)
            av_frame_free(&frame);
    }
    return frame;
}

static AVFrame *thumbnail(const AVFrame *source, int rotation)
{
    if (!source || source->width <= 0 || source->height <= 0 ||
        !sws_isSupportedInput(source->format))
        return NULL;
    double width = source->width, height = source->height;
    if (source->sample_aspect_ratio.num > 0 && source->sample_aspect_ratio.den > 0)
        width *= av_q2d(source->sample_aspect_ratio);
    bool sideways = rotation == 90 || rotation == 270;
    double scale = fmin(1.0, fmin((sideways ? 90 : 160) / width, (sideways ? 160 : 90) / height));
    int w = MPMAX(1, (int)lround(width * scale));
    int h = MPMAX(1, (int)lround(height * scale));
    AVFrame *small = rgb_frame(w, h);
    if (!small)
        return NULL;
    struct SwsContext *sws = sws_getContext(source->width, source->height, source->format,
        w, h, small->format, SWS_BILINEAR, NULL, NULL, NULL);
    if (!sws || sws_scale(sws, (const uint8_t *const *)source->data, source->linesize,
                          0, source->height, small->data, small->linesize) != h)
        av_frame_free(&small);
    sws_freeContext(sws);
    if (!small || (!sideways && rotation != 180))
        return small;

    AVFrame *turned = rgb_frame(sideways ? h : w, sideways ? w : h);
    if (turned) {
        for (int y = 0; y < h; ++y) {
            for (int x = 0; x < w; ++x) {
                int dx = sideways ? (rotation == 90 ? h - 1 - y : y) : w - 1 - x;
                int dy = sideways ? (rotation == 90 ? x : w - 1 - x) : h - 1 - y;
                memcpy(turned->data[0] + dy * turned->linesize[0] + dx * 3,
                       small->data[0] + y * small->linesize[0] + x * 3, 3);
            }
        }
    }
    av_frame_free(&small);
    return turned;
}

static char *encode_thumbnail(AVFrame *small)
{
    const AVCodec *png = avcodec_find_encoder(AV_CODEC_ID_PNG);
    AVCodecContext *ctx = png ? avcodec_alloc_context3(png) : NULL;
    AVPacket *image = av_packet_alloc();
    char *result = NULL;
    if (!ctx || !image)
        goto done;
    ctx->width = small->width;
    ctx->height = small->height;
    ctx->time_base = (AVRational){1, 1};
    ctx->pix_fmt = small->format;
    ctx->thread_count = 1;
    ctx->compression_level = 1;
    small->pts = 0;
    if (avcodec_open2(ctx, png, NULL) < 0 || avcodec_send_frame(ctx, small) < 0 ||
        avcodec_receive_packet(ctx, image) < 0 || image->size <= 0 || image->size > 65536)
        goto done;
    const char prefix[] = "data:image/png;base64,";
    int size = AV_BASE64_SIZE(image->size);
    result = talloc_size(NULL, sizeof(prefix) - 1 + size);
    memcpy(result, prefix, sizeof(prefix) - 1);
    if (!av_base64_encode(result + sizeof(prefix) - 1, size, image->data, image->size))
        TA_FREEP(&result);
done:
    av_packet_free(&image);
    avcodec_free_context(&ctx);
    return result;
}

char *timeline_decode(const AVCodecParameters *par, const AVPacket *packet,
                      int rotation, struct mp_cancel *cancel)
{
    if (!par || !packet || par->codec_type != AVMEDIA_TYPE_VIDEO || mp_cancel_test(cancel))
        return NULL;
    const AVCodec *decoder = avcodec_find_decoder(par->codec_id);
    AVCodecContext *ctx = decoder ? avcodec_alloc_context3(decoder) : NULL;
    AVFrame *frame = av_frame_alloc(), *small = NULL;
    char *result = NULL;
    if (!ctx || !frame || avcodec_parameters_to_context(ctx, par) < 0)
        goto done;
    ctx->thread_count = 1;
    ctx->max_pixels = 8192LL * 8192;
    ctx->flags |= AV_CODEC_FLAG_LOW_DELAY;
    ctx->err_recognition = AV_EF_EXPLODE;
    if (avcodec_open2(ctx, decoder, NULL) < 0 || mp_cancel_test(cancel) ||
        avcodec_send_packet(ctx, packet) < 0)
        goto done;
    int status = avcodec_receive_frame(ctx, frame);
    if (status == AVERROR(EAGAIN) && avcodec_send_packet(ctx, NULL) >= 0)
        status = avcodec_receive_frame(ctx, frame);
    if (status < 0 || mp_cancel_test(cancel) || !(frame->flags & AV_FRAME_FLAG_KEY) ||
        (frame->flags & AV_FRAME_FLAG_CORRUPT) || frame->decode_error_flags)
        goto done;
    small = thumbnail(frame, rotation);
    if (small && !mp_cancel_test(cancel))
        result = encode_thumbnail(small);
done:
    av_frame_free(&small);
    av_frame_free(&frame);
    avcodec_free_context(&ctx);
    return result;
}
