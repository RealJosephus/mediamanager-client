#pragma once

#include <stdbool.h>

// Internal mpv player-thread -> VO-thread messages. No image handles cross this boundary.
struct mm_mask_config {
    const char *graph;
    int width, height, output_width, output_height, channel;
    float hz, threshold, feather, temporal;
    bool require_hw_surface;
};
