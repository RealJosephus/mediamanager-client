// SPDX-License-Identifier: GPL-3.0-or-later
// Built inside the Android libavcodec tree. Only explicitly selected for the
// immersive player. Regular H.264 playback keeps its usual hardware decoder.
#include "avcodec.h"
#include "codec_internal.h"
#include "decode.h"
#include "internal.h"
#include "libavutil/imgutils.h"
#include "libavutil/stereo3d.h"
#include <edge264mvc.h>
#include <limits.h>

typedef struct MvcDecoder {
    Edge264MvcDecoder *decoder;
    AVPacket *pending;
    size_t cursor;
    int draining;
} MvcDecoder;

static int mvc_open(AVCodecContext *avctx)
{
    MvcDecoder *ctx = avctx->priv_data;
    Edge264MvcSettings settings;
    edge264mvc_default_settings(&settings);
    settings.max_frame_pixels = 4096 * 2160;
    settings.n_threads = avctx->thread_count > 0 ? FFMIN(avctx->thread_count, 8) : 0;
    ctx->pending = av_packet_alloc();
    if (!ctx->pending || edge264mvc_open(&ctx->decoder, &settings) != EDGE264MVC_OK)
        return AVERROR(ENOMEM);
    avctx->pix_fmt = AV_PIX_FMT_YUV420P;
    return 0;
}

static int mvc_close(AVCodecContext *avctx)
{
    MvcDecoder *ctx = avctx->priv_data;
    edge264mvc_close(&ctx->decoder);
    av_packet_free(&ctx->pending);
    return 0;
}

static void mvc_flush(AVCodecContext *avctx)
{
    MvcDecoder *ctx = avctx->priv_data;
    edge264mvc_flush(ctx->decoder);
    av_packet_unref(ctx->pending);
    ctx->cursor = 0;
    ctx->draining = 0;
}

static int mvc_pack(AVCodecContext *avctx, AVFrame *frame, const Edge264MvcFrame *pair)
{
    const Edge264MvcView *base = &pair->views[0], *dependent = &pair->views[1];
    const int width = pair->width_Y, height = pair->height_Y;
    int ret;
    AVStereo3D *stereo;

    // Drop an unpaired access unit, including a partial GOP after an exact seek.
    // Using either eye twice would hide a missing dependent stream.
    if (!base->planes[0] || !dependent->planes[0] || base->poc != dependent->poc ||
        ((base->flags | dependent->flags) & EDGE264MVC_VIEW_CONCEALED))
        return AVERROR(EAGAIN);
    if (pair->bit_depth_Y != 8 || pair->bit_depth_C != 8 || width <= 0 ||
        width > INT_MAX / 2 || height <= 0 || ((width | height) & 1) ||
        pair->width_C != width / 2 || pair->height_C != height / 2)
        return AVERROR(ENOSYS);

    ret = ff_set_dimensions(avctx, 2 * width, height);
    if (ret < 0)
        return ret;
    frame->format = avctx->pix_fmt;
    frame->width = 2 * width;
    frame->height = height;
    ret = ff_decode_frame_props(avctx, frame);
    if (ret < 0)
        return ret;
    ret = av_frame_get_buffer(frame, 32);
    if (ret < 0)
        return ret;
    for (int p = 0; p < 3; p++) {
        const int stride = p ? pair->stride_C : pair->stride_Y;
        const int w = p ? pair->width_C : width;
        const int h = p ? pair->height_C : height;
        av_image_copy_plane(frame->data[p], frame->linesize[p], base->planes[p], stride, w, h);
        av_image_copy_plane(frame->data[p] + w, frame->linesize[p], dependent->planes[p], stride, w, h);
    }
    frame->pts = base->pts;
    frame->duration = base->user_data;
    if (base->flags & EDGE264MVC_VIEW_IDR)
        frame->flags |= AV_FRAME_FLAG_KEY;
    av_frame_remove_side_data(frame, AV_FRAME_DATA_STEREO3D);
    stereo = av_stereo3d_create_side_data(frame);
    if (!stereo)
        return AVERROR(ENOMEM);
    stereo->type = AV_STEREO3D_SIDEBYSIDE;
    stereo->view = AV_STEREO3D_VIEW_PACKED;
    return 0;
}

static int mvc_receive(AVCodecContext *avctx, AVFrame *frame)
{
    MvcDecoder *ctx = avctx->priv_data;
    AVPacket *pkt = ctx->pending;
    for (;;) {
        Edge264MvcFrame pair;
        size_t start, size;
        int ret = edge264mvc_receive_frame(ctx->decoder, &pair);
        if (ret == EDGE264MVC_OK) {
            ret = mvc_pack(avctx, frame, &pair);
            edge264mvc_release_frame(ctx->decoder, &pair);
            if (ret == AVERROR(EAGAIN))
                continue;
            return ret;
        }
        if (ret == EDGE264MVC_END)
            return AVERROR_EOF;
        if (ret != EDGE264MVC_AGAIN || ctx->draining)
            return AVERROR_INVALIDDATA;

        if (ctx->cursor >= (size_t)pkt->size) {
            av_packet_unref(pkt);
            ret = ff_decode_get_packet(avctx, pkt);
            if (ret == AVERROR_EOF) {
                ctx->draining = 1;
                if (edge264mvc_send_end(ctx->decoder) != EDGE264MVC_OK)
                    return AVERROR_INVALIDDATA;
                continue;
            }
            if (ret < 0)
                return ret;
            ctx->cursor = edge264mvc_find_start_code(pkt->data, pkt->size);
        }
        // h264_mp4toannexb also handles avcC samples in Matroska. Keep a NAL
        // pending until both views in the decoder's reorder buffer can advance.
        if (ctx->cursor + 3 >= (size_t)pkt->size) {
            ctx->cursor = pkt->size;
            continue;
        }
        start = ctx->cursor + 3;
        size = edge264mvc_find_start_code(pkt->data + start, pkt->size - start);
        ret = edge264mvc_send_nal(ctx->decoder, pkt->data + start, size, pkt->pts, pkt->duration);
        if (ret == EDGE264MVC_AGAIN)
            continue;
        ctx->cursor = start + size;
        if (ret == EDGE264MVC_NOMEM)
            return AVERROR(ENOMEM);
        if (ret == EDGE264MVC_INVALID)
            return AVERROR_INVALIDDATA;
        if (ret == EDGE264MVC_UNSUPPORTED && size && (pkt->data[start] & 31) == 20)
            return AVERROR(ENOSYS);
    }
}

const FFCodec ff_h264_mvc_decoder = {
    .p.name          = "h264_mvc",
    CODEC_LONG_NAME("H.264 MVC stereo (edge264-mvc)"),
    .p.type          = AVMEDIA_TYPE_VIDEO,
    .p.id            = AV_CODEC_ID_H264,
    .p.capabilities  = AV_CODEC_CAP_DELAY | AV_CODEC_CAP_OTHER_THREADS | AV_CODEC_CAP_AVOID_PROBING,
    .caps_internal   = FF_CODEC_CAP_INIT_CLEANUP | FF_CODEC_CAP_SETS_FRAME_PROPS | FF_CODEC_CAP_AUTO_THREADS,
    .priv_data_size  = sizeof(MvcDecoder),
    .init            = mvc_open,
    .close           = mvc_close,
    .flush           = mvc_flush,
    .bsfs            = "h264_mp4toannexb",
    FF_CODEC_RECEIVE_FRAME_CB(mvc_receive),
};
