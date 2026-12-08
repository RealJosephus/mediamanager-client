#include "stereo_pair.h"
#include <limits.h>
#include <string.h>
#include <libavcodec/avcodec.h>
#include <libavutil/common.h>
#include <libavutil/imgutils.h>
#include <libavutil/mem.h>
#include <libavutil/opt.h>
#include <libavutil/pixdesc.h>
#include <libavutil/stereo3d.h>

bool mm_hevc_stereo_views(enum AVCodecID codec, const uint8_t *config, int size)
{
    if (codec != AV_CODEC_ID_HEVC || !config || size <= 0 || size > INT_MAX - AV_INPUT_BUFFER_PADDING_SIZE)
        return false;
    const AVCodec *hevc = avcodec_find_decoder_by_name("hevc");
    if (!hevc)
        return false;
    AVCodecContext *decoder = avcodec_alloc_context3(hevc);
    if (!decoder)
        return false;
    unsigned count = 0, ids[2];
    bool stereo = false;
    decoder->thread_count = 1;
    decoder->extradata = av_mallocz((size_t)size + AV_INPUT_BUFFER_PADDING_SIZE);
    if (decoder->extradata) {
        memcpy(decoder->extradata, config, size);
        decoder->extradata_size = size;
    }
    if (decoder->extradata && avcodec_open2(decoder, hevc, NULL) >= 0 &&
        av_opt_get_array_size(decoder->priv_data, "view_ids_available", 0, &count) >= 0 &&
        count == 2 &&
        av_opt_get_array(decoder->priv_data, "view_ids_available", 0, 0, 2, AV_OPT_TYPE_UINT, ids) >= 0)
        stereo = ids[0] != ids[1];
    avcodec_free_context(&decoder);
    return stereo;
}

static int view_id(const AVFrame *frame)
{
    const AVFrameSideData *side = av_frame_get_side_data(frame, AV_FRAME_DATA_VIEW_ID);
    int id;
    if (!side || side->size != sizeof(id))
        return -1;
    memcpy(&id, side->data, sizeof(id));
    return id;
}

static enum AVStereo3DView view_position(const AVFrame *frame)
{
    const AVFrameSideData *side = av_frame_get_side_data(frame, AV_FRAME_DATA_STEREO3D);
    if (!side || side->size < sizeof(AVStereo3D))
        return AV_STEREO3D_VIEW_UNSPEC;
    return ((const AVStereo3D *)side->data)->view;
}

static int pack(AVFrame *out, AVFrame *left, AVFrame *right)
{
    int error = av_frame_apply_cropping(left, AV_FRAME_CROP_UNALIGNED);
    if (error < 0)
        return error;
    error = av_frame_apply_cropping(right, AV_FRAME_CROP_UNALIGNED);
    if (error < 0)
        return error;
    if (left->format != right->format || left->width != right->width ||
        left->height != right->height || left->width <= 0 || left->width > INT_MAX / 2)
        return AVERROR_INVALIDDATA;
    const AVPixFmtDescriptor *desc = av_pix_fmt_desc_get(left->format);
    if (!desc || desc->flags & (AV_PIX_FMT_FLAG_HWACCEL | AV_PIX_FMT_FLAG_BITSTREAM | AV_PIX_FMT_FLAG_PAL))
        return AVERROR(ENOSYS);
    out->format = left->format;
    out->width = 2 * left->width;
    out->height = left->height;
    error = av_frame_get_buffer(out, 32);
    if (error < 0)
        return error;
    error = av_frame_copy_props(out, left);
    if (error < 0)
        return error;

    int planes = av_pix_fmt_count_planes(left->format);
    if (planes <= 0 || planes > AV_NUM_DATA_POINTERS)
        return AVERROR_INVALIDDATA;
    for (int plane = 0; plane < planes; plane++) {
        if (!left->data[plane] || !right->data[plane] || !out->data[plane])
            return AVERROR_INVALIDDATA;
        int bytes = av_image_get_linesize(left->format, left->width, plane);
        if (bytes <= 0 || av_image_get_linesize(out->format, out->width, plane) != 2LL * bytes)
            return AVERROR_INVALIDDATA;
        int rows = plane == 1 || plane == 2 ? AV_CEIL_RSHIFT(out->height, desc->log2_chroma_h) : out->height;
        av_image_copy_plane(out->data[plane], out->linesize[plane],
                            left->data[plane], left->linesize[plane], bytes, rows);
        av_image_copy_plane(out->data[plane] + bytes, out->linesize[plane],
                            right->data[plane], right->linesize[plane], bytes, rows);
    }
    av_frame_remove_side_data(out, AV_FRAME_DATA_VIEW_ID);
    av_frame_remove_side_data(out, AV_FRAME_DATA_STEREO3D);
    AVStereo3D *stereo = av_stereo3d_create_side_data(out);
    if (!stereo)
        return AVERROR(ENOMEM);
    stereo->type = AV_STEREO3D_SIDEBYSIDE;
    stereo->view = AV_STEREO3D_VIEW_PACKED;
    return 0;
}

int mm_pack_hevc_view(AVFrame **pending, AVFrame *frame)
{
    int id = view_id(frame);
    if (id < 0 || frame->pts == AV_NOPTS_VALUE) {
        av_frame_free(pending);
        return AVERROR_INVALIDDATA;
    }
    AVFrame *first = *pending;
    if (!first || first->pts != frame->pts || view_id(first) == id) {
        if (!first) {
            *pending = first = av_frame_alloc();
            if (!first)
                return AVERROR(ENOMEM);
        }
        av_frame_unref(first);
        av_frame_move_ref(first, frame);
        return 0;
    }
    enum AVStereo3DView a = view_position(first), b = view_position(frame);
    if ((a == AV_STEREO3D_VIEW_LEFT || a == AV_STEREO3D_VIEW_RIGHT) && a == b) {
        av_frame_free(pending);
        return AVERROR_INVALIDDATA;
    }
    bool first_left = a == AV_STEREO3D_VIEW_LEFT || b == AV_STEREO3D_VIEW_RIGHT;
    if (!first_left && a != AV_STEREO3D_VIEW_RIGHT && b != AV_STEREO3D_VIEW_LEFT)
        first_left = view_id(first) < id;
    AVFrame *out = av_frame_alloc();
    int error = out ? pack(out, first_left ? first : frame, first_left ? frame : first) : AVERROR(ENOMEM);
    av_frame_free(pending);
    if (error >= 0) {
        av_frame_unref(frame);
        av_frame_move_ref(frame, out);
    }
    av_frame_free(&out);
    return error < 0 ? error : 1;
}
