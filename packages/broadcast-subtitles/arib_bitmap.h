// SPDX-License-Identifier: GPL-3.0-or-later
#pragma once

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

struct b24_bitmap {
    int x, y, width, height;
    bool flash[128];
    uint8_t *pixels;
};

// An ARIB indexed PNG uses the broadcast palette and a separate list of
// flashing indices. The caller owns the returned row-major index plane.
bool mm_b24_bitmap(struct b24_bitmap *out, const uint8_t *data, size_t n, size_t budget);
