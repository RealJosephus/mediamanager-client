// SPDX-License-Identifier: GPL-3.0-or-later
#pragma once
#include <libavcodec/avcodec.h>

struct mp_cancel;
char *timeline_decode(const AVCodecParameters *par, const AVPacket *packet,
                      int rotation, struct mp_cancel *cancel);
