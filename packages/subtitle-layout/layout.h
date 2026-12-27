// SPDX-License-Identifier: GPL-3.0-or-later
#pragma once
#include <stdint.h>

// All coordinates and translations are display pixels. Rectangles are half-open.
// Inputs contain only covered pixels, already transformed to the viewport.
enum mm_mode { MM_AUTO, MM_ORIGINAL, MM_SPLIT, MM_BAR };
enum mm_cue_flags {
    MM_ANCHOR = 1, MM_LOCK = 2, MM_VERTICAL = 4, MM_DIALOGUE = 8,
    // At a fresh seek only, the caller can supply a just-ended ordinary cue
    // which actually overlapped the remaining cue on the same media clock.
    // Its coverage seeds placement but is never part of visible output.
    MM_HISTORY = 16,
};
enum { MM_MAX_DIM = 16384, MM_MAX_RECTS = 65536, MM_GAP_MS = 350, MM_AHEAD_MS = 3000 };

struct mm_rect { int x0, y0, x1, y1; };
struct mm_cue {
    const struct mm_rect *rects;
    int count, id, flags, margin, reserve;
};
struct mm_screen {
    int width, height, left, top, right, bottom;
    int64_t pts_ms;
    int mode, gap;
};
struct mm_position { int x, y; };
struct mm_layout {
    struct mm_screen screen;
    struct mm_position delta[2];
    int cue[2], flags[2], margin[2], peak[2];
    int64_t peak_pts[2], last_shown[2], empty_since;
    int valid, visible;
};

// Reused scratch space. One per player, kept off decoder and renderer stacks.
struct mm_scratch {
    int starts[MM_MAX_DIM], next[MM_MAX_RECTS * 2];
    union {
        // Keep the original scratch size and alignment. The union of blocked
        // displacements only needs a farthest endpoint at each start.
        int64_t blocked[4 * MM_MAX_DIM + 2];
        struct {
            int until[4 * MM_MAX_DIM + 2];
            int edges[2][MM_MAX_DIM + 1], runs[2][MM_MAX_DIM];
        } columns;
    };
};

// A zero-initialized layout starts a new timeline. The caller must also reset
// it when switching files, selecting a different pair, or seeking.
int mm_solve(struct mm_layout *layout, struct mm_scratch *scratch,
             const struct mm_screen *screen, const struct mm_cue cues[2]);
