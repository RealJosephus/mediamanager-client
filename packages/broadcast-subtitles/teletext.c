// The libzvbi decoder normally publishes a page on the next *different*
// header. A subtitle PID can repeat one page indefinitely. At each PES
// boundary format a copy of the active page, after parity and X/26 repair.
// Never synthesize a header or mutate the decoder's reception state.
#include "packet.c"
#include "exp-gfx.h"

#define API(name) __attribute__((export_name(#name)))
#define WIDTH 480
#define HEIGHT 250
#define CC_WIDTH (34 * 16)
#define CC_HEIGHT (15 * 26)
#define AREA (CC_WIDTH * CC_HEIGHT)

static vbi_decoder *decoder;
static vbi_page page;
static vbi_char previous_cells[34 * 15];
static int target, dirty, subno;
static uint8_t line[42];
static uint8_t indices[AREA];
static uint32_t runs[2 * AREA];
static struct raw_page raw;
static unsigned count;

API(open_page) uint8_t *open_page(int number, int region) {
    if (number < 0x100 || number > 0x899 || (number & 15) > 9 || (number & 240) > 144)
        return NULL;
    if (decoder) vbi_decoder_delete(decoder);
    decoder = vbi_decoder_new();
    if (!decoder) return NULL;
    decoder->event_mask = VBI_EVENT_TTX_PAGE;
    vbi_teletext_set_default_region(decoder, region);
    vbi_teletext_set_level(decoder, VBI_WST_LEVEL_3p5);
    target = number;
    dirty = 0;
    return line;
}

API(put_line) void put_line(void) {
    for (unsigned i = 0; i < sizeof(line); ++i) line[i] = vbi_rev8(line[i]);
    int address = vbi_unham16p(line);
    if (address < 0 || !vbi_decode_teletext(decoder, line)) return;
    cache_page *record = decoder->vt.raw_page[address & 7].page;
    if (record->pgno == target && record->function == PAGE_FUNCTION_LOP) {
        dirty = 1;
        subno = record->subno;
    }
}

API(finish_page) int finish_page(void) {
    if (!dirty) return 0;
    dirty = 0;
    raw = decoder->vt.raw_page[(target >> 8) & 7];
    if (raw.page->pgno == target && raw.page->function == PAGE_FUNCTION_LOP) {
        lop_parity_check(raw.page, &raw);
        if (!vbi_format_vt_page(decoder, &page, raw.page, VBI_WST_LEVEL_3p5, 25, FALSE))
            return 0;
    } else if (!vbi_fetch_vt_page(decoder, &page, target, subno, VBI_WST_LEVEL_3p5, 25, FALSE)) {
        return 0;
    }
    for (int i = page.columns; i < 25 * page.columns; ++i)
        if (page.text[i].flash && page.text[i].opacity != VBI_TRANSPARENT_SPACE) return 2;
    return 1;
}

// Keep both channels on the same field in the line-21 decoder. This
// preserves repeated control suppression, XDS and text-service switching.
// Only the chosen displayed page ever crosses the WebAssembly boundary.
API(open_channel) int open_channel(int number) {
    if (number < 1 || number > 4) return 0;
    if (decoder) vbi_decoder_delete(decoder);
    decoder = vbi_decoder_new();
    if (!decoder) return 0;
    decoder->event_mask = VBI_EVENT_CAPTION;
    memset(previous_cells, 0, sizeof(previous_cells));
    target = number;
    return 1;
}

API(put_pair) void put_pair(unsigned first, unsigned second, double milliseconds) {
    uint8_t bytes[2] = {first, second};
    decoder->time = 1.0 + milliseconds / 1000.0;
    vbi_decode_caption(decoder, target <= 2 ? 21 : 284, bytes);
    vbi_caption_check_loss(decoder);
}

API(finish_channel) int finish_channel(void) {
    if (!vbi_fetch_cc_page(decoder, &page, target, TRUE)
            || page.columns != 34 || page.rows != 15)
        return 0;
    // libzvbi publishes a line at the next word boundary. Paint a private
    // snapshot of the word in progress too. A pop-on page must stay hidden
    // until EOC, and adding box margins must not modify the decoder's text.
    const cc_channel *ch = &decoder->cc.channel[target - 1];
    if ((ch->mode == MODE_PAINT_ON || ch->mode == MODE_ROLL_UP)
            && ch->line && ch->row >= 0 && ch->row < 15
            && ch->col1 >= 1 && ch->col <= 33 && ch->col > ch->col1) {
        vbi_char *row = page.text + ch->row * 34;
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
    if (!memcmp(previous_cells, page.text, sizeof(previous_cells))) return 0;
    memcpy(previous_cells, page.text, sizeof(previous_cells));
    for (int i = 0; i < page.columns * page.rows; ++i)
        if (page.text[i].flash && page.text[i].opacity != VBI_TRANSPARENT_SPACE) return 2;
    return 1;
}

// A transparent cell, a transparent background and a translucent subtitle
// box have distinct opacity. Use palette indices, including the DRCS CLUT,
// so equal RGB values in unrelated entries don't erase the foreground.
API(draw_page) uint32_t *draw_page(int visible) {
    const int cc = target <= 4;
    const unsigned width = cc ? CC_WIDTH : WIDTH, height = cc ? CC_HEIGHT : HEIGHT;
    memset(indices, 0, width * height);
    if (cc)
        vbi_draw_cc_page_region(&page, VBI_PIXFMT_PAL8, indices, width, 0, 0, 34, 15);
    else
        vbi_draw_vt_page_region(&page, VBI_PIXFMT_PAL8, indices, width, 0, 0, 40, 25, 0, visible);
    unsigned length = 0;
    for (unsigned y = 0; y < height; ++y) {
        for (unsigned x = 0; x < width; ++x) {
            vbi_char *cell = &page.text[y / (cc ? 26 : 10) * page.columns + x / (cc ? 16 : 12)];
            unsigned index = indices[y * width + x];
            if (cc && cell->flash && !visible) index = cell->background;
            uint32_t color = 0;
            if ((cc || y >= 10) && index < 40 && index != VBI_TRANSPARENT_BLACK
                    && cell->opacity != VBI_TRANSPARENT_SPACE) {
                color = page.color_map[index];
                if (index == cell->background) {
                    if (cell->opacity == VBI_TRANSPARENT_FULL) color = 0;
                    if (cell->opacity == VBI_SEMI_TRANSPARENT)
                        color = (color & 0x00ffffff) | 0x80000000u;
                }
            }
            if (length && runs[length - 1] == color) ++runs[length - 2];
            else {
                runs[length++] = 1;
                runs[length++] = color;
            }
        }
    }
    count = length;
    return runs;
}

API(run_length) unsigned run_length(void) {
    return count;
}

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
