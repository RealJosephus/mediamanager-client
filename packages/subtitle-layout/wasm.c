// SPDX-License-Identifier: GPL-3.0-or-later
#include "layout.h"
#include <stddef.h>

#define EXPORT(name) __attribute__((export_name(#name)))

static struct mm_rect spans[2][MM_MAX_RECTS];
static struct mm_cue cues[2];
static struct mm_screen viewport;
static struct mm_layout layout;
static struct mm_scratch scratch;

// The module has no imports, heap allocator, filesystem or clock. Each video
// owns one instance. The caller rewrites the spans only on a coverage change.
EXPORT(reset) void reset(void)
{
    layout = (struct mm_layout){0};
}

EXPORT(begin) void begin(int w, int h, int left, int top, int right, int bottom,
                         int pts_ms, int mode, int gap)
{
    viewport = (struct mm_screen){w, h, left, top, right, bottom, pts_ms, mode, gap};
    cues[0].count = cues[1].count = 0;
}

EXPORT(rects) int rects(int slot)
{
    return (unsigned)slot < 2 ? (int)(uintptr_t)spans[slot] : 0;
}

EXPORT(track) void track(int slot, int count, int id, int flags, int margin, int reserve)
{
    if ((unsigned)slot < 2)
        cues[slot] = (struct mm_cue){spans[slot], count, id, flags, margin, reserve};
}

EXPORT(solve) int solve(void)
{
    return mm_solve(&layout, &scratch, &viewport, cues);
}

EXPORT(offset) int offset(int slot, int axis)
{
    if ((unsigned)slot >= 2 || !(layout.visible & (1 << slot))) return 0;
    return axis ? layout.delta[slot].y : layout.delta[slot].x;
}

// Clang can lower struct assignments to these even in a freestanding build.
void *memcpy(void *dst, const void *src, size_t n)
{
    unsigned char *p = dst;
    const unsigned char *q = src;
    for (size_t i = 0; i < n; i++) p[i] = q[i];
    return dst;
}
void *memset(void *dst, int value, size_t n)
{
    unsigned char *p = dst;
    for (size_t i = 0; i < n; i++) p[i] = (unsigned char)value;
    return dst;
}
