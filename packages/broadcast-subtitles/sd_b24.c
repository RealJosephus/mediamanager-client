// SPDX-License-Identifier: GPL-3.0-or-later
#include <math.h>
#include <string.h>

#include "common/common.h"
#include "demux/stheader.h"
#include "mpv_talloc.h"
#include "options/options.h"
#include "sub/mpv_layout.h"
#include "sub/sd.h"
#include "arib_decoder.h"
#include "arib_tables.h"
#include "caption_paint.h"

// A group may carry up to 64 timed redraws. Keep both the next real
// packets and any scheduled erasure that precedes the following packet.
enum { LIVE = 12, QUEUE = LIVE + 64 };

struct cue {
    struct b24_page *page;
    double start;
    unsigned serial;
    int reserve;
};

struct arib {
    struct mm_b24_decoder *decoder;
    struct mm_painter *painter;
    struct mm_layer picture;
    struct cue queue[QUEUE];
    unsigned serial, rendered, drawn;
    int count, x, y, dw, dh;
};

static void draw_bitmap(struct mp_image *image, const struct b24_mark *m, int phase)
{
    const uint8_t *colors = m->object->data;
    for (int y = MPMAX(0, -m->y); y < MPMIN(m->h, image->h - m->y); y++) {
        uint8_t *row = image->planes[0] + (m->y + y) * image->stride[0];
        for (int x = MPMAX(0, -m->x); x < MPMIN(m->w, image->w - m->x); x++) {
            int k = colors[128 + y * m->w + x];
            if (!phase || !colors[k])
                mm_blend(row + (m->x + x) * 4, b24_colors[k], 255);
        }
    }
}

static void draw_glyph(struct mp_image *image, const struct b24_mark *m)
{
    struct b24_object *o = m->object;
    int left = m->x + (m->w - m->font_w) / 2;
    int top = m->y + (m->h - m->font_h) / 2;
    for (int y = MPMAX(0, -top); y < MPMIN(m->font_h, image->h - top); y++) {
        uint8_t *row = image->planes[0] + (top + y) * image->stride[0];
        int offset = (y * o->height / m->font_h) * o->width;
        for (int x = MPMAX(0, -left); x < MPMIN(m->font_w, image->w - left); x++) {
            int bit = (offset + x * o->width / m->font_w) * o->depth;
            int value = 0;
            for (int k = 0; k < o->depth; k++, bit++)
                value = value * 2 + ((o->data[bit / 8] >> (7 - bit % 8)) & 1);
            mm_blend(row + (x + left) * 4, m->fg, 255 * value / ((1 << o->depth) - 1));
        }
    }
}

static void decorate(struct mp_image *img, const struct b24_mark *m)
{
    int t = MPMAX(1, m->font_h / 18);
    if (m->underline || (m->highlight & 1))
        mm_rect(img, m->x, m->y + m->h - t, m->w, t, m->fg);
    if (m->highlight & 2)
        mm_rect(img, m->x + m->w - t, m->y, t, m->h, m->fg);
    if (m->highlight & 4)
        mm_rect(img, m->x, m->y, m->w, t, m->fg);
    if (m->highlight & 8)
        mm_rect(img, m->x, m->y, t, m->h, m->fg);
}

static void compose(struct arib *b, const struct cue *cue, double pts)
{
    const struct b24_page *page = cue->page;
    int phase = page->flashing && fmod(pts - cue->start, 1.0) >= 0.5;
    unsigned key = cue->serial * 2 + phase;
    if (b->rendered == key)
        return;
    b->rendered = key;
    mm_layer_free(&b->picture);
    if (!mm_layer_new(&b->picture, 0, 0, page->width, page->height))
        return;
    struct mp_image *image = b->picture.image;
    bool pending = false;
    for (int i = 0; i < page->count; i++) {
        const struct b24_mark *m = &page->marks[i];
        if (m->x >= page->width || m->y >= page->height || m->x + m->w <= 0 || m->y + m->h <= 0)
            continue;
        if (m->object && !m->object->depth) {
            if (pending) {
                mm_paint_letters(b->painter, image, 0);
                pending = false;
            }
            draw_bitmap(image, m, phase);
            continue;
        }
        if (!m->combine)
            mm_rect(image, m->x, m->y, m->w, m->h, m->bg);
        if (m->flash == (phase ? 1 : -1))
            continue;
        decorate(image, m);
        if (m->object) {
            draw_glyph(image, m);
        } else if (m->code != ' ' && m->code != 0x3000) {
            if (!pending) {
                mm_letters(b->painter, page->width, page->height);
                pending = true;
            }
            mm_letter(b->painter, (struct mm_letter){
                .code = m->code, .fg = m->fg, .edge_color = m->edge,
                .x = m->x + m->w / 2, .y = m->y + m->h / 2, .size = m->font_h,
                .stretch = MPCLAMP(100 * m->font_w / m->font_h, 1, 800),
                .bold = m->bold, .italic = m->italic, .edge = m->edge ? 3 : 0,
                .font = "sans-serif",
            });
        }
    }
    if (pending)
        mm_paint_letters(b->painter, image, 0);
    mm_layer_crop(&b->picture);
}

static int current(struct arib *b, double pts)
{
    for (int i = b->count - 1; i >= 0; i--)
        if (b->queue[i].start <= pts)
            return i;
    return -1;
}

static void trim(struct arib *b, int count)
{
    while (b->count > count)
        mm_b24_page_free(b->queue[--b->count].page);
}

static void display(void *opaque, double pts, struct b24_page *page)
{
    struct arib *b = opaque;
    while (b->count && b->queue[b->count - 1].start >= pts)
        trim(b, b->count - 1);
    if (b->count == QUEUE) {
        mm_b24_page_free(b->queue[0].page);
        memmove(b->queue, b->queue + 1, (QUEUE - 1) * sizeof(*b->queue));
        b->count--;
    }
    struct cue *cue = &b->queue[b->count++];
    *cue = (struct cue){ .start = pts, .page = page, .serial = ++b->serial };
    if (page && !page->anchored) {
        int top = page->height, bottom = 0;
        for (int i = 0; i < page->count; i++) {
            const struct b24_mark *m = &page->marks[i];
            top = MPMIN(top, m->y);
            bottom = MPMAX(bottom, m->y + m->h);
        }
        if (top + bottom >= page->height && bottom - top <= page->height / 3)
            cue->reserve = bottom - top;
    }
}

static bool accepts(struct sd *sd, double pts)
{
    struct arib *b = sd->priv;
    if (pts != MP_NOPTS_VALUE && b->count > 2) {
        int remove = current(b, pts) - 1;
        if (remove > 0) {
            for (int i = 0; i < remove; i++)
                mm_b24_page_free(b->queue[i].page);
            b->count -= remove;
            memmove(b->queue, b->queue + remove, b->count * sizeof(*b->queue));
        }
    }
    return b->count < LIVE;
}

static void decode(struct sd *sd, struct demux_packet *packet)
{
    struct arib *b = sd->priv;
    double pts = MP_PTS_OR_DEF(packet->pts, packet->dts);
    if (pts == MP_NOPTS_VALUE || packet->len < 1)
        return;
    int i = current(b, pts);
    mm_b24_decode(b->decoder, packet->buffer, packet->len, pts,
                   i >= 0 ? b->queue[i].page : NULL, display, b);
}

static struct sd_times cue_times(struct sd *sd, double pts)
{
    struct arib *b = sd->priv;
    int i = current(b, pts);
    struct sd_times result = { .start = MP_NOPTS_VALUE, .end = MP_NOPTS_VALUE };
    if (i >= 0 && b->queue[i].page) {
        result.start = b->queue[i].start;
        if (i + 1 < b->count)
            result.end = b->queue[i + 1].start;
    }
    return result;
}

static struct sub_bitmaps *images(struct sd *sd, struct mp_osd_res dim, int format, double pts)
{
    struct arib *b = sd->priv;
    int i = current(b, pts);
    double history = 0;
    if (i > 0 && !b->queue[i].page && sd->layout_speed > 0) {
        double gap = ((pts - b->queue[i].start) * 1000 + 1) * sd->layout_speed;
        if (gap <= MM_GAP_MS) {
            history = gap;
            i--;
        }
    }
    if (i < 0 || !b->queue[i].page)
        return NULL;
    const struct cue *cue = &b->queue[i];
    const struct b24_page *page = cue->page;
    compose(b, cue, pts);
    struct mp_image *img = b->picture.image;
    if (!img) {
        b->drawn = 0;
        return NULL;
    }
    struct sub_bitmap part = {
        .bitmap = img->planes[0], .stride = img->stride[0], .w = img->w, .h = img->h,
        .x = b->picture.x, .y = b->picture.y, .dw = img->w, .dh = img->h,
    };
    struct sub_bitmaps result = {
        .format = SUBBITMAP_BGRA, .parts = &part, .num_parts = 1,
        .packed = img, .packed_w = img->w, .packed_h = img->h,
        .video_color_space = true, .mm_cue = cue->serial,
        .mm_flags = (page->anchored ? MM_ANCHOR : 0) | (page->vertical ? MM_VERTICAL : 0),
        .mm_history_ms = history, .mm_age_ms = (pts - cue->start) * 1000 * sd->layout_speed,
    };
    for (int j = i + 1; sd->layout_pair && j < b->count; j++) {
        struct cue *next = &b->queue[j];
        if (next->start > pts + MM_AHEAD_MS * 0.001 ||
            (!b->queue[j - 1].page && next->start >= b->queue[j - 1].start + MM_GAP_MS * 0.001))
            break;
        if (next->page)
            result.mm_reserve = MPMAX(result.mm_reserve, next->reserve * page->height / next->page->height);
    }
    osd_rescale_bitmaps(&result, page->width, page->height, dim, 0);
    result.mm_reserve = (result.mm_reserve * part.dh + part.h - 1) / part.h;
    result.change_id = b->drawn != b->rendered || b->x != part.x || b->y != part.y ||
                       b->dw != part.dw || b->dh != part.dh;
    if (!history) {
        b->drawn = b->rendered;
        b->x = part.x; b->y = part.y; b->dw = part.dw; b->dh = part.dh;
    }
    return sub_bitmaps_copy(NULL, &result);
}

static void reset(struct sd *sd)
{
    struct arib *b = sd->priv;
    trim(b, 0);
    b->rendered = b->drawn = 0;
    mm_layer_free(&b->picture);
    mm_b24_decoder_reset(b->decoder);
}

static void uninit(struct sd *sd)
{
    struct arib *b = sd->priv;
    reset(sd);
    mm_painter_free(b->painter);
    mm_b24_free(b->decoder);
}

static int init(struct sd *sd)
{
    if (!sd->codec->mm_b24_service)
        return -1;
    struct arib *b = sd->priv = talloc_zero(sd, struct arib);
    b->decoder = mm_b24_new(sd->codec->mm_b24_service, sd->codec->mm_b24_mobile);
    if (!b->decoder)
        return -1;
    b->painter = mm_painter_new(sd);
    if (!b->painter) {
        mm_b24_free(b->decoder);
        return -1;
    }
    return 0;
}

const struct sd_functions sd_b24 = {
    .name = "arib-b24",
    .init = init,
    .decode = decode,
    .get_bitmaps = images,
    .get_times = cue_times,
    .accepts_packet = accepts,
    .reset = reset,
    .uninit = uninit,
};
