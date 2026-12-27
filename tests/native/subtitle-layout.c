// SPDX-License-Identifier: GPL-3.0-or-later
#include "layout.h"
#include <stdio.h>
#include <stdlib.h>

// Plain integer stream shared with the WebAssembly test runner.
static struct mm_rect spans[2][MM_MAX_RECTS];
static struct mm_scratch scratch;
static struct mm_layout layout;

static int number(void)
{
    int result;
    if (scanf("%d", &result) != 1) exit(2);
    return result;
}

int main(void)
{
    int reset;
    while (scanf("%d", &reset) == 1) {
        if (reset) layout = (struct mm_layout){0};
        struct mm_screen v;
        v.width = number();
        v.height = number();
        v.left = number();
        v.top = number();
        v.right = number();
        v.bottom = number();
        v.pts_ms = number();
        v.mode = number();
        v.gap = number();
        struct mm_cue cues[2];
        for (int k = 0; k < 2; k++) {
            struct mm_cue *c = &cues[k];
            c->rects = spans[k];
            c->count = number();
            c->id = number();
            c->flags = number();
            c->margin = number();
            c->reserve = number();
            if (c->count < 0 || c->count > MM_MAX_RECTS) return 2;
            for (int i = 0; i < c->count; i++) {
                struct mm_rect *r = &spans[k][i];
                r->x0 = number();
                r->y0 = number();
                r->x1 = number();
                r->y1 = number();
            }
        }
        int collision = mm_solve(&layout, &scratch, &v, cues);
        printf("%d", collision);
        for (int k = 0; k < 2; k++) {
            struct mm_position move = layout.visible & (1 << k)
                ? layout.delta[k] : (struct mm_position){0};
            printf(" %d %d", move.x, move.y);
        }
        putchar('\n');
    }
    return ferror(stdin) ? 2 : 0;
}
