// The libzvbi decoder normally publishes a page on the next *different*
// header. A subtitle PID can repeat one page indefinitely. At each PES
// boundary format a copy of the active page, after parity and X/26 repair.
// Never synthesize a header or mutate the decoder's reception state.
#include "packet.c"
#include "exp-gfx.h"

#define API(name) __attribute__((export_name(#name)))
#define WIDTH 480
#define HEIGHT 250
#define AREA (WIDTH * HEIGHT)

static vbi_decoder *decoder;
static vbi_page page;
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

// A transparent cell, a transparent background and a translucent subtitle
// box have distinct opacity. Use palette indices, including the DRCS CLUT,
// so equal RGB values in unrelated entries don't erase the foreground.
API(draw_page) uint32_t *draw_page(int visible) {
    memset(indices, 0, sizeof(indices));
    vbi_draw_vt_page_region(&page, VBI_PIXFMT_PAL8, indices, WIDTH, 0, 0, 40, 25, 0, visible);
    unsigned length = 0;
    for (unsigned y = 0; y < HEIGHT; ++y) {
        for (unsigned x = 0; x < WIDTH; ++x) {
            vbi_char *cell = &page.text[y / 10 * page.columns + x / 12];
            unsigned index = indices[y * WIDTH + x];
            uint32_t color = 0;
            if (y >= 10 && index < 40 && index != VBI_TRANSPARENT_BLACK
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
