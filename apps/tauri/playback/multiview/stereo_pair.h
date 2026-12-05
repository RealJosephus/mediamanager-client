#pragma once

#include <stdbool.h>
#include <libavcodec/codec_id.h>
#include <libavutil/frame.h>

// Inspect the coded VPS, including the case where the preview uses a platform decoder.
bool mm_hevc_stereo_views(enum AVCodecID codec, const uint8_t *config, int size);

// Consume one decoded view. A complete pair replaces frame and returns 1.
// The caller owns pending, clears it on a seek and releases it on decoder shutdown.
int mm_pack_hevc_view(AVFrame **pending, AVFrame *frame);
