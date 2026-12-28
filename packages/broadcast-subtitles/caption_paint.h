// SPDX-License-Identifier: GPL-3.0-or-later
#pragma once

#include <stdbool.h>
#include <stdint.h>
#include <ass/ass.h>

#include "video/mp_image.h"

struct sd;
struct mm_painter;

// Layers are premultiplied BGRA, colors passed to paint operations are
// straight 0xAARRGGBB. All eight playback targets use little-endian video.
struct mm_layer {
    struct mp_image *image;
    int x, y;
};

struct mm_letter {
    uint32_t code, fg, edge_color;
    int x, y, size, stretch, edge;
    bool bold, italic, underline, strike;
    int rotation;
    const char *font;
};

struct mm_painter *mm_painter_new(struct sd *sd);
void mm_painter_free(struct mm_painter *p);
void mm_letters(struct mm_painter *p, int width, int height);
void mm_letter(struct mm_painter *p, struct mm_letter letter);
void mm_paint_letters(struct mm_painter *p, struct mp_image *image, int inset);
ASS_Image *mm_shape(struct mm_painter *p, int width, int height,
                    const char *event, double spacing, bool background);

void mm_blend(uint8_t *pixel, uint32_t color, unsigned coverage);
void mm_rect(struct mp_image *image, int x, int y, int w, int h, uint32_t color);
void mm_erase(struct mp_image *image, int x, int y, int w, int h);
bool mm_layer_new(struct mm_layer *layer, int x, int y, int w, int h);
void mm_layer_free(struct mm_layer *layer);
void mm_layer_add(struct mm_layer *dst, const struct mm_layer *src,
                  int left, int top, int right, int bottom, unsigned alpha);
bool mm_layer_crop(struct mm_layer *layer);
