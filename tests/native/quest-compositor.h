// SPDX-License-Identifier: GPL-3.0-or-later
#pragma once
#include <openxr/openxr.h>
#include <stdbool.h>

struct composed_eye {
    unsigned movie, opposite, caption, panel;
    double movie_x, caption_x, caption_y, panel_y;
};

void check_compositor_output(XrSession session, const XrCompositionLayerBaseHeader **layers, uint32_t count,
                             int angle, bool swapped, struct composed_eye eyes[2]);
