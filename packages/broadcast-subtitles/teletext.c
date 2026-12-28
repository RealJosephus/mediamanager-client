// The libzvbi decoder normally publishes a page on the next *different*
// header. A subtitle PID can repeat one page indefinitely. At each PES
// boundary format a copy of the active page, after parity and X/26 repair.
// Never synthesize a header or mutate the decoder's reception state.
#include "packet.c"
#include "exp-gfx.h"

#include "mm_vbi.h"
#define WIDTH 480
#define HEIGHT 250
#define CC_WIDTH (34 * 16)
#define CC_HEIGHT (15 * 26)
#define AREA (CC_WIDTH * CC_HEIGHT)

struct mm_vbi {
    vbi_decoder *decoder;
    vbi_page page;
    vbi_char previous_cells[34 * 15];
    int target, dirty, subno;
    uint8_t line[42];
    uint8_t indices[AREA];
    uint32_t runs[2 * AREA];
    struct raw_page raw;
    unsigned count;
};

#ifndef __wasm__
struct mm_vbi *mm_vbi_new(void) {
    return calloc(1, sizeof(struct mm_vbi));
}

void mm_vbi_free(struct mm_vbi *vbi) {
    if (!vbi) return;
    if (vbi->decoder) vbi_decoder_delete(vbi->decoder);
    free(vbi);
}
#endif

uint8_t *mm_vbi_open_page(struct mm_vbi *ctx, int number, int region) {
    if (number < 0x100 || number > 0x899 || (number & 15) > 9 || (number & 240) > 144)
        return NULL;
    if (ctx->decoder) vbi_decoder_delete(ctx->decoder);
    ctx->decoder = vbi_decoder_new();
    if (!ctx->decoder) return NULL;
    ctx->decoder->event_mask = VBI_EVENT_TTX_PAGE;
    vbi_teletext_set_default_region(ctx->decoder, region);
    vbi_teletext_set_level(ctx->decoder, VBI_WST_LEVEL_3p5);
    ctx->target = number;
    ctx->dirty = 0;
    return ctx->line;
}

void mm_vbi_put_line(struct mm_vbi *ctx) {
    for (unsigned i = 0; i < sizeof(ctx->line); ++i) ctx->line[i] = vbi_rev8(ctx->line[i]);
    int address = vbi_unham16p(ctx->line);
    if (address < 0 || !vbi_decode_teletext(ctx->decoder, ctx->line)) return;
    cache_page *record = ctx->decoder->vt.raw_page[address & 7].page;
    if (record->pgno == ctx->target && record->function == PAGE_FUNCTION_LOP) {
        ctx->dirty = 1;
        ctx->subno = record->subno;
    }
}

int mm_vbi_finish_page(struct mm_vbi *ctx) {
    if (!ctx->dirty) return 0;
    ctx->dirty = 0;
    ctx->raw = ctx->decoder->vt.raw_page[(ctx->target >> 8) & 7];
    if (ctx->raw.page->pgno == ctx->target && ctx->raw.page->function == PAGE_FUNCTION_LOP) {
        lop_parity_check(ctx->raw.page, &ctx->raw);
        if (!vbi_format_vt_page(ctx->decoder, &ctx->page, ctx->raw.page, VBI_WST_LEVEL_3p5, 25, FALSE))
            return 0;
    } else if (!vbi_fetch_vt_page(ctx->decoder, &ctx->page, ctx->target, ctx->subno, VBI_WST_LEVEL_3p5, 25, FALSE)) {
        return 0;
    }
    for (int i = ctx->page.columns; i < 25 * ctx->page.columns; ++i)
        if (ctx->page.text[i].flash && ctx->page.text[i].opacity != VBI_TRANSPARENT_SPACE) return 2;
    return 1;
}

// Keep both channels on the same field in the line-21 decoder. This
// preserves repeated control suppression, XDS and text-service switching.
// Only the chosen displayed page ever crosses the WebAssembly boundary.
int mm_vbi_open_channel(struct mm_vbi *ctx, int number) {
    if (number < 1 || number > 4) return 0;
    if (ctx->decoder) vbi_decoder_delete(ctx->decoder);
    ctx->decoder = vbi_decoder_new();
    if (!ctx->decoder) return 0;
    ctx->decoder->event_mask = VBI_EVENT_CAPTION;
    memset(ctx->previous_cells, 0, sizeof(ctx->previous_cells));
    ctx->target = number;
    return 1;
}

void mm_vbi_put_pair(struct mm_vbi *ctx, unsigned first, unsigned second, double milliseconds) {
    uint8_t bytes[2] = {first, second};
    ctx->decoder->time = 1.0 + milliseconds / 1000.0;
    vbi_decode_caption(ctx->decoder, ctx->target <= 2 ? 21 : 284, bytes);
    vbi_caption_check_loss(ctx->decoder);
}

int mm_vbi_finish_channel(struct mm_vbi *ctx) {
    if (!vbi_fetch_cc_page(ctx->decoder, &ctx->page, ctx->target, TRUE)
            || ctx->page.columns != 34 || ctx->page.rows != 15)
        return 0;
    // libzvbi publishes a line at the next word boundary. Paint a private
    // snapshot of the word in progress too. A pop-on page must stay hidden
    // until EOC, and adding box margins must not modify the decoder's text.
    const cc_channel *ch = &ctx->decoder->cc.channel[ctx->target - 1];
    if ((ch->mode == MODE_PAINT_ON || ch->mode == MODE_ROLL_UP)
            && ch->line && ch->row >= 0 && ch->row < 15
            && ch->col1 >= 1 && ch->col <= 33 && ch->col > ch->col1) {
        vbi_char *row = ctx->page.text + ch->row * 34;
        memcpy(row, ch->line, sizeof(*row) * 34);
        const int edge[2] = { ch->col1 - 1, ch->col };
        for (int i = 0; i < 2; ++i) {
            vbi_char *margin = row + edge[i];
            const vbi_char *neighbor = margin + (i ? -1 : 1);
            if (margin->opacity == VBI_TRANSPARENT_SPACE && neighbor->unicode != 0x20) {
                *margin = *neighbor;
                margin->unicode = 0x20;
            }
        }
    }
    if (!memcmp(ctx->previous_cells, ctx->page.text, sizeof(ctx->previous_cells))) return 0;
    memcpy(ctx->previous_cells, ctx->page.text, sizeof(ctx->previous_cells));
    for (int i = 0; i < ctx->page.columns * ctx->page.rows; ++i)
        if (ctx->page.text[i].flash && ctx->page.text[i].opacity != VBI_TRANSPARENT_SPACE) return 2;
    return 1;
}

// A transparent cell, a transparent background and a translucent subtitle
// box have distinct opacity. Use palette indices, including the DRCS CLUT,
// so equal RGB values in unrelated entries don't erase the foreground.
uint32_t *mm_vbi_draw_page(struct mm_vbi *ctx, int visible) {
    const int cc = ctx->target <= 4;
    const unsigned width = cc ? CC_WIDTH : WIDTH, height = cc ? CC_HEIGHT : HEIGHT;
    memset(ctx->indices, 0, width * height);
    if (cc)
        vbi_draw_cc_page_region(&ctx->page, VBI_PIXFMT_PAL8, ctx->indices, width, 0, 0, 34, 15);
    else
        vbi_draw_vt_page_region(&ctx->page, VBI_PIXFMT_PAL8, ctx->indices, width, 0, 0, 40, 25, 0, visible);
    unsigned length = 0;
    for (unsigned y = 0; y < height; ++y) {
        for (unsigned x = 0; x < width; ++x) {
            vbi_char *cell = &ctx->page.text[y / (cc ? 26 : 10) * ctx->page.columns + x / (cc ? 16 : 12)];
            unsigned index = ctx->indices[y * width + x];
            if (cc && cell->flash && !visible) index = cell->background;
            uint32_t color = 0;
            if ((cc || y >= 10) && index < 40 && index != VBI_TRANSPARENT_BLACK
                    && cell->opacity != VBI_TRANSPARENT_SPACE) {
                color = ctx->page.color_map[index];
                if (index == cell->background) {
                    if (cell->opacity == VBI_TRANSPARENT_FULL) color = 0;
                    if (cell->opacity == VBI_SEMI_TRANSPARENT)
                        color = (color & 0x00ffffff) | 0x80000000u;
                }
            }
            if (length && ctx->runs[length - 1] == color) ++ctx->runs[length - 2];
            else {
                ctx->runs[length++] = 1;
                ctx->runs[length++] = color;
            }
        }
    }
    ctx->count = length;
    return ctx->runs;
}

unsigned mm_vbi_run_length(struct mm_vbi *ctx) {
    return ctx->count;
}

#ifdef __wasm__
#define API(name) __attribute__((export_name(#name)))
static struct mm_vbi state;

API(open_page) uint8_t *open_page(int number, int region) {
    return mm_vbi_open_page(&state, number, region);
}
API(put_line) void put_line(void) { mm_vbi_put_line(&state); }
API(finish_page) int finish_page(void) { return mm_vbi_finish_page(&state); }
API(open_channel) int open_channel(int number) { return mm_vbi_open_channel(&state, number); }
API(put_pair) void put_pair(unsigned first, unsigned second, double milliseconds) {
    mm_vbi_put_pair(&state, first, second, milliseconds);
}
API(finish_channel) int finish_channel(void) { return mm_vbi_finish_channel(&state); }
API(draw_page) uint32_t *draw_page(int visible) { return mm_vbi_draw_page(&state, visible); }
API(run_length) unsigned run_length(void) { return mm_vbi_run_length(&state); }

// One WebAssembly instance per worker and track. Reentry is never required.
#include <pthread.h>
#include <errno.h>
#include <string.h>

int pthread_once(pthread_once_t *once, void (*init)(void)) {
    if (!*once) {
        *once = 1;
        init();
    }
    return 0;
}
int pthread_mutex_init(pthread_mutex_t *mutex, const pthread_mutexattr_t *attr) {
    if (attr) return EINVAL;
    memset(mutex, 0, sizeof(*mutex));
    return 0;
}
int pthread_mutex_destroy(pthread_mutex_t *mutex) {
    return *(unsigned char *)mutex ? EBUSY : 0;
}
int pthread_mutex_trylock(pthread_mutex_t *mutex) {
    if (*(unsigned char *)mutex) return EBUSY;
    *(unsigned char *)mutex = 1;
    return 0;
}
int pthread_mutex_lock(pthread_mutex_t *mutex) {
    if (pthread_mutex_trylock(mutex)) __builtin_trap();
    return 0;
}
int pthread_mutex_unlock(pthread_mutex_t *mutex) {
    if (!*(unsigned char *)mutex) __builtin_trap();
    *(unsigned char *)mutex = 0;
    return 0;
}
#endif
