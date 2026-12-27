// SPDX-License-Identifier: GPL-3.0-or-later
#pragma once
#include <stdbool.h>
#include <stdint.h>
#include "layout.h"

struct osd_state;
struct sub_bitmap;
struct sub_bitmap_list;
struct sub_bitmaps;
struct ass_track;

struct mm_ass_window {
    struct ass_track *track;
    int64_t from, until, since;
    int count, id, flags, lines, peak;
};

// Decoder annotations are read-only snapshots, in the decoder's own timeline.
void mm_ass_describe(struct mm_ass_window *window, struct ass_track *track,
                     int64_t ts, struct sub_bitmaps *images);
int64_t mm_ass_previous(struct ass_track *track, int64_t ts, double speed);
int mm_bitmap_height(const struct sub_bitmap *parts, int count, int height);

// All three functions run under osd->lock.
bool mm_layout_pair_locked(struct osd_state *osd);
void mm_layout_clear_locked(struct osd_state *osd);
void mm_layout_render_locked(struct osd_state *osd, struct sub_bitmap_list *list,
                             double pts, int draw_flags, struct sub_bitmaps *previous[2]);
