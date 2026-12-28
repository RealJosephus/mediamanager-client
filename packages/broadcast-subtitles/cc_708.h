// SPDX-License-Identifier: GPL-3.0-or-later
#pragma once

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

enum { CC_ROWS = 15, CC_COLS = 42, CC_WINDOWS = 8 };

struct cc_pen {
    uint8_t size, offset, tag, font, edge, fg, bg, edge_color;
    bool italic, underline;
};

struct cc_glyph {
    uint16_t code;
    struct cc_pen pen;
};

struct cc_style {
    uint8_t fill, border, border_color, print, scroll, justify, direction, effect;
    bool wrap;
    double duration;
};

struct cc_window {
    int id, priority, x, y, anchor, rows, columns, line, offset, ps, ws;
    bool defined, visible, relative, row_lock, column_lock;
    double from, start, end;
    struct cc_pen pen;
    struct cc_style style;
    struct cc_glyph cells[CC_ROWS * CC_COLS];
};

struct cc_screen {
    struct cc_window windows[CC_WINDOWS];
    int current;
};

static inline bool mm_708_vertical(const struct cc_window *w) { return w->style.print >= 2; }
static inline int mm_708_lines(const struct cc_window *w) { return mm_708_vertical(w) ? w->columns : w->rows; }
static inline int mm_708_length(const struct cc_window *w) { return mm_708_vertical(w) ? w->rows : w->columns; }
int mm_708_cell(const struct cc_window *w, int line, int offset);
double mm_708_fraction(const struct cc_window *w, double pts);
bool mm_708_active(const struct cc_window *w, double pts);

struct mm_708 {
    struct cc_screen screen;
    bool wide;
    uint16_t (*korean)(uint8_t lead, uint8_t trail);
    double until;
    bool delayed;
    uint8_t deferred[128], partial[66];
    size_t held, count;
};

typedef void (*mm_708_display)(void *opaque, double pts, const struct cc_screen *screen);

void mm_708_reset(struct mm_708 *cc);
void mm_708_tick(struct mm_708 *cc, double time, mm_708_display display, void *opaque);
void mm_708_input(struct mm_708 *cc, double pts, const uint8_t *input, size_t size,
                  mm_708_display display, void *opaque);
