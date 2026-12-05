#include "stereo_pair.h"
#include <assert.h>
#include <stdio.h>
#include <string.h>
#include <libavutil/pixfmt.h>
#include <libavutil/stereo3d.h>

static AVFrame *view(int64_t pts, int id, enum AVStereo3DView eye, uint16_t y)
{
    AVFrame *frame = av_frame_alloc();
    assert(frame);
    frame->format = AV_PIX_FMT_YUV420P10;
    frame->width = 32;
    frame->height = 16;
    frame->pts = pts;
    frame->duration = 125;
    frame->color_trc = AVCOL_TRC_BT709;
    assert(av_frame_get_buffer(frame, 32) == 0);
    for (int plane = 0; plane < 3; plane++) {
        for (int row = 0; row < (plane ? 8 : 16); row++) {
            uint16_t *pixels = (uint16_t *)(frame->data[plane] + row * frame->linesize[plane]);
            for (int x = 0; x < (plane ? 16 : 32); x++)
                pixels[x] = y + plane + row;
        }
    }
    AVFrameSideData *side = av_frame_new_side_data(frame, AV_FRAME_DATA_VIEW_ID, sizeof(id));
    assert(side);
    memcpy(side->data, &id, sizeof(id));
    AVStereo3D *stereo = av_stereo3d_create_side_data(frame);
    assert(stereo);
    stereo->type = AV_STEREO3D_FRAMESEQUENCE;
    stereo->view = eye;
    return frame;
}

int main(void)
{
    AVFrame *pending = NULL;
    AVFrame *frame = view(0, 7, AV_STEREO3D_VIEW_LEFT, 400);
    assert(mm_pack_hevc_view(&pending, frame) == 0 && !frame->data[0]);
    av_frame_free(&frame);
    // Drop an unpaired old timestamp and a duplicate eye. A right eye can arrive first.
    for (int i = 0; i < 2; i++) {
        frame = view(125, 3, AV_STEREO3D_VIEW_RIGHT, 600 + i);
        assert(mm_pack_hevc_view(&pending, frame) == 0);
        av_frame_free(&frame);
    }
    frame = view(125, 7, AV_STEREO3D_VIEW_LEFT, 200);
    assert(mm_pack_hevc_view(&pending, frame) == 1 && !pending);
    assert(frame->pts == 125 && frame->duration == 125 && frame->color_trc == AVCOL_TRC_BT709);
    assert(frame->width == 64 && frame->height == 16);
    for (int plane = 0; plane < 3; plane++) {
        int half = plane ? 16 : 32;
        for (int row = 0; row < (plane ? 8 : 16); row++) {
            uint16_t *pixels = (uint16_t *)(frame->data[plane] + row * frame->linesize[plane]);
            for (int x = 0; x < 2 * half; x++)
                assert(pixels[x] == (x < half ? 200 : 601) + plane + row);
        }
    }
    assert(!av_frame_get_side_data(frame, AV_FRAME_DATA_VIEW_ID));
    const AVFrameSideData *side = av_frame_get_side_data(frame, AV_FRAME_DATA_STEREO3D);
    assert(side && ((const AVStereo3D *)side->data)->type == AV_STEREO3D_SIDEBYSIDE);
    av_frame_free(&frame);
    frame = view(250, 1, AV_STEREO3D_VIEW_LEFT, 20);
    assert(mm_pack_hevc_view(&pending, frame) == 0);
    av_frame_free(&frame);
    frame = view(250, 2, AV_STEREO3D_VIEW_LEFT, 30);
    assert(mm_pack_hevc_view(&pending, frame) < 0 && !pending);
    av_frame_free(&frame);
    frame = view(AV_NOPTS_VALUE, 0, AV_STEREO3D_VIEW_UNSPEC, 100);
    assert(mm_pack_hevc_view(&pending, frame) < 0 && !pending);
    av_frame_free(&frame);
    puts("Verified 10-bit stereo planes, timestamps, view ordering, duplicate and unpaired eyes");
    return 0;
}
