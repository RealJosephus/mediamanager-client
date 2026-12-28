// SPDX-License-Identifier: GPL-3.0-or-later
#include "cc_708.h"

#include <math.h>
#include <string.h>

static int smaller(int a, int b) { return a < b ? a : b; }

bool mm_708_active(const struct cc_window *w, double pts)
{
    return w->defined && (w->visible || (w->end > w->start && pts < w->end));
}

double mm_708_fraction(const struct cc_window *w, double pts)
{
    if (w->end <= w->start || pts >= w->end)
        return w->visible;
    if (pts <= w->start)
        return w->from;
    return w->from + (w->visible - w->from) * (pts - w->start) / (w->end - w->start);
}

static void show(struct cc_window *w, bool visible, double time)
{
    if (w->visible == visible)
        return;
    w->from = mm_708_fraction(w, time);
    w->visible = visible;
    w->end = w->start = time;
    if (w->style.effect == 1 || w->style.effect == 2)
        w->end += fabs(visible - w->from) * w->style.duration;
}

static void clamp_cursor(struct cc_window *w)
{
    w->line = smaller(w->line, mm_708_lines(w) - 1);
    w->offset = smaller(w->offset, mm_708_length(w));
}

static void define(struct cc_window *w, const uint8_t *p, bool wide)
{
    int ws = p[6] >> 3 & 7, ps = p[6] & 7;
    // Redefining an existing window keeps the pen, text and overlapping
    // cells. Only a new style number resets the corresponding attributes.
    if (!w->defined) {
        memset(w, 0, sizeof(*w));
        w->defined = true;
        w->id = *p & 7;
        if (!ws) ws = 1;
        if (!ps) ps = 1;
    }
    if (ws && w->ws != ws) {
        w->ws = ws;
        w->style = (struct cc_style) {
            .justify = ws == 6 ? 2 : 0, .print = ws == 7 ? 2 : 0,
            .scroll = ws == 7 ? 1 : 3, .fill = ws == 2 || ws == 5 ? 192 : 0,
            .wrap = ws >= 4 && ws <= 6,
        };
    }
    if (ps && w->ps != ps) {
        w->ps = ps;
        w->pen = (struct cc_pen) {
            .font = ps >= 6 ? ps - 3 : ps - 1, .size = 1, .offset = 1,
            .fg = 63, .bg = ps >= 6 ? 192 : 0, .edge = ps >= 6 ? 3 : 0,
        };
    }
    w->priority = p[1] & 7;
    w->row_lock = p[1] & 16;
    w->column_lock = p[1] & 8;
    bool visible = p[1] & 32;
    if (w->visible != visible)
        w->start = w->end = 0;
    w->visible = visible;
    w->relative = p[2] & 128;
    w->y = p[2] & 127;
    w->x = p[3];
    w->anchor = p[4] >> 4;
    if (w->anchor > 8)
        w->anchor = 0;
    int rows = smaller(CC_ROWS, (p[4] & 15) + 1);
    int columns = smaller(wide ? CC_COLS : 32, (p[5] & 63) + 1);
    for (int y = 0; y < w->rows; y++) {
        int start = y < rows ? smaller(columns, w->columns) : 0;
        memset(w->cells + y * CC_COLS + start, 0, (w->columns - start) * sizeof(*w->cells));
    }
    w->rows = rows;
    w->columns = columns;
    clamp_cursor(w);
}

// Translate reading order to fixed-stride, top-down screen coordinates.
// Both pen motion and roll-up use the same transform in all directions.
static bool reversed(const struct cc_window *w)
{
    return w->style.scroll == (mm_708_vertical(w) ? 0 : 2);
}

int mm_708_cell(const struct cc_window *w, int line, int offset)
{
    if (reversed(w))
        line = mm_708_lines(w) - 1 - line;
    if (w->style.print & 1)
        offset = mm_708_length(w) - 1 - offset;
    return mm_708_vertical(w) ? offset * CC_COLS + line : line * CC_COLS + offset;
}

static void locate(struct cc_window *w, int y, int x)
{
    int line = smaller(mm_708_lines(w) - 1, mm_708_vertical(w) ? x : y);
    int offset = smaller(mm_708_length(w) - 1, mm_708_vertical(w) ? y : x);
    w->line = reversed(w) ? mm_708_lines(w) - 1 - line : line;
    if (w->style.print & 1)
        offset = mm_708_length(w) - 1 - offset;
    w->offset = w->style.justify ? 0 : offset;
}

static void clear_window(struct cc_window *w)
{
    memset(w->cells, 0, sizeof(w->cells));
    w->line = w->offset = 0;
}

static void erase_line(struct cc_window *w)
{
    for (int i = 0; i < mm_708_length(w); i++)
        w->cells[mm_708_cell(w, w->line, i)] = (struct cc_glyph){0};
    w->offset = 0;
}

static void new_line(struct cc_window *w)
{
    w->offset = 0;
    if (w->line + 1 < mm_708_lines(w)) {
        w->line++;
        return;
    }
    for (int i = 0; i + 1 < mm_708_lines(w); i++)
        for (int j = 0; j < mm_708_length(w); j++)
            w->cells[mm_708_cell(w, i, j)] = w->cells[mm_708_cell(w, i + 1, j)];
    erase_line(w);
}

static void backspace(struct cc_window *w)
{
    if (w->offset)
        w->cells[mm_708_cell(w, w->line, --w->offset)] = (struct cc_glyph){0};
}

static void put(struct cc_window *w, uint16_t code)
{
    if (w->offset >= mm_708_length(w)) {
        if (!w->style.wrap)
            return;
        struct cc_glyph word[CC_COLS];
        int n = 0;
        if (code != ' ') {
            for (int j = w->offset - 1; j >= 0; j--) {
                struct cc_glyph glyph = w->cells[mm_708_cell(w, w->line, j)];
                if (!glyph.code || glyph.code == ' ' || glyph.code == 0x200b)
                    break;
                word[n++] = glyph;
            }
            if (n == mm_708_length(w))
                n = 0;
            for (int j = 0; j < n; j++)
                backspace(w);
            if (w->offset && w->cells[mm_708_cell(w, w->line, w->offset - 1)].code == ' ')
                backspace(w);
        }
        new_line(w);
        while (n > 0)
            w->cells[mm_708_cell(w, w->line, w->offset++)] = word[--n];
        if (code == ' ')
            return;
    }
    w->cells[mm_708_cell(w, w->line, w->offset++)] = (struct cc_glyph){code, w->pen};
}

static const uint16_t g2[128] = {
    [0x20] = 0x200b, [0x21] = 0xfeff, [0x25] = 0x2026, [0x2a] = 0x0160,
    [0x2c] = 0x0152, [0x30] = 0x2588, [0x31] = 0x2018, [0x32] = 0x2019,
    [0x33] = 0x201c, [0x34] = 0x201d, [0x35] = 0x2022, [0x39] = 0x2122,
    [0x3a] = 0x0161, [0x3c] = 0x0153, [0x3d] = 0x2120, [0x3f] = 0x0178,
    [0x76] = 0x215b, [0x77] = 0x215c, [0x78] = 0x215d, [0x79] = 0x215e,
    [0x7a] = 0x2502, [0x7b] = 0x2510, [0x7c] = 0x2514, [0x7d] = 0x2500,
    [0x7e] = 0x2518, [0x7f] = 0x250c,
};

// Mask and argument bytes are never interpreted as DLY, DLC or RST,
// including in reserved/variable-length extensions split between packets.
static size_t command_size(const uint8_t *p, size_t available)
{
    uint8_t op = *p;
    if (op == 0x10) {
        if (available < 2)
            return 2;
        uint8_t ext = p[1];
        if (ext < 32)
            return 2 + (ext >> 3);
        if (ext < 128 || ext >= 160)
            return 2;
        if (ext < 144)
            return ext < 136 ? 6 : 7;
        return 3 + (available >= 3 ? p[2] & 63 : 0);
    }
    if (op < 32)
        return op >= 24 ? 3 : op >= 16 ? 2 : 1;
    if (op < 136 || op >= 160)
        return 1;
    if (op <= 141)
        return 2;
    if (op == 0x90 || op == 0x92)
        return 3;
    if (op == 0x91)
        return 4;
    if (op == 0x97)
        return 5;
    return op >= 0x98 ? 7 : 1;
}

static bool apply(struct mm_708 *cc, const uint8_t *p, double pts)
{
    struct cc_screen *s = &cc->screen;
    uint8_t op = p[0];
    if (op >= 0x80 && op <= 0x87) {
        s->current = s->windows[op & 7].defined ? op & 7 : -1;
        return false;
    }
    if (op >= 0x88 && op <= 0x8c) {
        bool dirty = false;
        for (int i = 0; i < CC_WINDOWS; i++) {
            struct cc_window *w = &s->windows[i];
            if (!w->defined || !(p[1] & (1 << i)))
                continue;
            dirty |= mm_708_active(w, pts);
            if (op == 0x88) {
                clear_window(w);
            } else if (op == 0x8c) {
                w->defined = false;
                if (s->current == i)
                    s->current = -1;
            } else {
                show(w, op == 0x8b ? !w->visible : op == 0x89, pts);
                dirty |= mm_708_active(w, pts);
            }
        }
        return dirty;
    }
    if (op >= 0x98 && op <= 0x9f) {
        s->current = op & 7;
        struct cc_window *w = &s->windows[s->current];
        bool active = mm_708_active(w, pts);
        define(w, p, cc->wide);
        return active || mm_708_active(w, pts);
    }
    if (s->current < 0)
        return false;
    struct cc_window *w = &s->windows[s->current];
    switch (op) {
    case 0x08: backspace(w); break;
    case 0x0c: clear_window(w); break;
    case 0x0d: new_line(w); break;
    case 0x0e: erase_line(w); break;
    case 0x10:
        if (p[1] >= 0x20 && p[1] <= 0x7f)
            put(w, g2[p[1]] ? g2[p[1]] : '_');
        else if (p[1] >= 0xa0)
            put(w, p[1] == 0xa0 ? 0x33c4 : '_');
        else
            return false;
        break;
    case 0x18: {
        uint16_t code = p[1] && cc->korean ? cc->korean(p[1], p[2]) : p[1] * 256 + p[2];
        put(w, code < 32 || (code >= 0xd800 && code <= 0xdfff) ? 0xfffd : code);
        break;
    }
    case 0x90:
        w->pen.tag = p[1] >> 4;
        w->pen.offset = p[1] >> 2 & 3;
        w->pen.size = p[1] & 3;
        w->pen.italic = p[2] & 128;
        w->pen.underline = p[2] & 64;
        w->pen.edge = p[2] >> 3 & 7;
        w->pen.font = p[2] & 7;
        return false;
    case 0x91:
        w->pen.fg = p[1];
        w->pen.bg = p[2];
        w->pen.edge_color = p[3] & 63;
        return false;
    case 0x92:
        locate(w, p[1] & 15, p[2] & 63);
        return false;
    case 0x97:
        w->style = (struct cc_style) {
            .fill = p[1], .border = (p[2] >> 6) | ((p[3] & 128) >> 5),
            .border_color = p[2] & 63, .wrap = p[3] & 64,
            .print = p[3] >> 4 & 3, .scroll = p[3] >> 2 & 3, .justify = p[3] & 3,
            .duration = (p[4] >> 4) * 0.5, .direction = p[4] >> 2 & 3, .effect = p[4] & 3,
        };
        clamp_cursor(w);
        break;
    default:
        if (op < 32 || (op >= 128 && op < 160))
            return false;
        put(w, op == 127 ? 0x266a : op);
        break;
    }
    return mm_708_active(w, pts);
}

void mm_708_reset(struct mm_708 *cc)
{
    memset(&cc->screen, 0, sizeof(cc->screen));
    cc->screen.current = -1;
    cc->held = cc->count = 0;
    cc->delayed = false;
    cc->until = 0;
}

static bool delay(struct mm_708 *cc, const uint8_t *p, double pts)
{
    if (*p != 0x8d || !p[1])
        return false;
    cc->until = pts + p[1] * 0.1;
    cc->delayed = true;
    return true;
}

void mm_708_tick(struct mm_708 *cc, double time, mm_708_display display, void *opaque)
{
    while (cc->delayed && cc->until <= time) {
        double pts = cc->until;
        cc->delayed = false;
        size_t used = 0;
        bool dirty = false;
        while (used < cc->held) {
            const uint8_t *p = cc->deferred + used;
            used += command_size(p, cc->held - used);
            if (delay(cc, p, pts))
                break;
            dirty |= apply(cc, p, pts);
        }
        cc->held -= used;
        memmove(cc->deferred, cc->deferred + used, cc->held);
        if (dirty)
            display(opaque, pts, &cc->screen);
    }
}

void mm_708_input(struct mm_708 *cc, double pts, const uint8_t *input, size_t size,
                  mm_708_display display, void *opaque)
{
    mm_708_tick(cc, pts, display, opaque);
    if (size == 1 && *input == 0x8f)
        cc->count = 0;
    bool dirty = false;
    for (size_t i = 0; i < size; i++) {
        const uint8_t *p = cc->partial;
        cc->partial[cc->count++] = input[i];
        if (cc->count < command_size(p, cc->count))
            continue;
        size_t n = cc->count;
        cc->count = 0;
        if (*p == 0x8f) {
            mm_708_reset(cc);
            dirty = true;
            continue;
        }
        // Display at the deadline, or earlier on delay cancellation or a
        // full receiver buffer. A nested DLY can begin another interval.
        while (cc->delayed && (cc->held + n >= sizeof(cc->deferred) || *p == 0x8e)) {
            cc->until = pts;
            mm_708_tick(cc, pts, display, opaque);
            if (*p == 0x8e)
                break;
        }
        if (*p == 0x8e)
            continue;
        if (cc->delayed) {
            memcpy(cc->deferred + cc->held, p, n);
            cc->held += n;
        } else if (!delay(cc, p, pts)) {
            dirty |= apply(cc, p, pts);
        }
    }
    if (dirty)
        display(opaque, pts, &cc->screen);
}
