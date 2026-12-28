// SPDX-License-Identifier: GPL-3.0-or-later
#pragma once

#include "arib_transport.h"

enum { B24_MARKS = 4096, B24_BYTES = 8 * 1024 * 1024 };

struct mm_b24_decoder;
struct b24_object {
    struct mm_b24_decoder *owner;
    unsigned references;
    size_t bytes;
    int width, height, depth; // depth == 0 identifies an indexed PNG unit
    uint8_t data[];
};

struct b24_mark {
    int x, y, w, h, font_w, font_h;
    uint32_t code, fg, bg, edge;
    int flash, highlight;
    bool underline, bold, italic, combine;
    struct b24_object *object;
};

struct b24_page {
    int width, height, count;
    bool vertical, anchored, flashing;
    struct b24_mark marks[];
};

typedef void (*mm_b24_display)(void *opaque, double pts, struct b24_page *page);

struct mm_b24_decoder *mm_b24_new(int service, bool mobile);
void mm_b24_decoder_reset(struct mm_b24_decoder *d);
void mm_b24_free(struct mm_b24_decoder *d);
// The decoder owns the storage budget. Release all retained pages before
// freeing the decoder. A null page represents a timed clear command.
void mm_b24_page_free(struct b24_page *page);
bool mm_b24_decode(struct mm_b24_decoder *d, const uint8_t *input, size_t size,
                   double pts, const struct b24_page *previous, mm_b24_display display, void *opaque);
