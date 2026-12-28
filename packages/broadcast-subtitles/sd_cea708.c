// SPDX-License-Identifier: GPL-3.0-or-later
#include <math.h>
#include <string.h>
#include <strings.h>

#include "common/common.h"
#include "demux/stheader.h"
#include "mpv_talloc.h"
#include "options/options.h"
#include "sub/mpv_layout.h"
#include "sub/sd.h"
#include "cc_transport.h"
#include "cc_708.h"
#include "caption_paint.h"
#include "cc_kr.h"

// A 128-byte delayed command buffer can describe at most 64 deadlines.
// Keep those projections separate from the decoded look-ahead, so DLC
// and RST can replace them without losing already-presented pictures.
enum { LIVE = 12, QUEUE = LIVE + 66, PAD = 4, HEIGHT = 720 };

struct cue {
    struct cc_screen *screen;
    double start, until;
    int serial, flags, reserve;
    bool flashing;
};

struct dtv {
    struct mm_708 receiver, forecast;
    struct mm_painter *painter;
    int width;
    struct cue queue[QUEUE];
    int serial, stored, count;
    struct mm_layer windows[CC_WINDOWS], picture;
    int rendered, phase, version, drawn;
    int x, y, dw, dh;
    double animation;
};

static uint32_t color(uint8_t v, int phase)
{
    unsigned opacity = v >> 6;
    if (opacity == 3 || (opacity == 1 && phase))
        return 0;
    uint32_t alpha = opacity == 2 ? 128 : 255;
    return alpha << 24 | (v >> 4 & 3) * 85 << 16 | (v >> 2 & 3) * 85 << 8 | (v & 3) * 85;
}

static struct mp_rect bounds(struct dtv *b, const struct cc_window *w)
{
    int width = lround(b->width * 0.8 * w->columns / (b->receiver.wide ? 42 : 32));
    int height = lround(576.0 * w->rows / CC_ROWS);
    double x = w->x / (w->relative ? 99.0 : b->receiver.wide ? 209.0 : 159.0);
    double y = w->y / (w->relative ? 99.0 : 74.0);
    int left = b->width / 10 + lround(b->width * 0.8 * x - (w->anchor % 3) * width * 0.5);
    int top = 72 + lround(576 * y - (w->anchor / 3) * height * 0.5);
    left = MPCLAMP(left, 0, b->width - width);
    top = MPCLAMP(top, 0, HEIGHT - height);
    return (struct mp_rect){left, top, left + width, top + height};
}

static void outline(struct mp_image *img, int x, int y, int w, int h, int thickness,
                    uint32_t upper, uint32_t lower)
{
    mm_rect(img, x, y, w, thickness, upper);
    mm_rect(img, x, y + thickness, thickness, h - thickness, upper);
    mm_rect(img, x + w - thickness, y + thickness, thickness, h - thickness, lower);
    mm_rect(img, x + thickness, y + h - thickness, w - thickness * 2, thickness, lower);
}

static void draw_letter(struct dtv *b, struct mp_image *image, const struct cc_glyph *g,
                        int x, int y, int w, int h)
{
    static const char *const fonts[8] = {
        "sans-serif", "Courier New", "serif", "monospace", "sans-serif", "fantasy", "cursive", "sans-serif",
    };
    struct cc_pen p = g->pen;
    if (g->code == 0x200b || g->code == 0xfeff) {
        mm_erase(image, x + PAD, y + PAD, w, h);
        return;
    }
    mm_rect(image, x + PAD, y + PAD, w, h, color(p.bg, b->phase));
    uint32_t fg = color(p.fg, b->phase);
    if (!fg)
        return;
    double scale = p.size == 0 ? 0.75 : p.size == 2 ? 1.25 : 1;
    if (p.offset == 0 || p.offset == 2)
        scale *= 0.75;
    uint16_t code = g->code;
    if (p.font == 7 && code >= 'a' && code <= 'z') {
        scale *= 0.8;
        code -= 'a' - 'A';
    }
    int size = lround(h * 0.81 * scale);
    if (code == 0x33c4) {
        size /= 2;
        outline(image, x + PAD + 1, y + PAD + h / 4, w - 2, h / 2, 1, fg, fg);
    }
    mm_letter(b->painter, (struct mm_letter){
        .code = code, .fg = fg, .edge_color = color(p.edge_color, 0),
        .font = fonts[p.font], .italic = p.italic, .underline = p.underline,
        .bold = code == 0x33c4, .edge = p.edge,
        .x = x + w / 2, .y = y + lround(h * (p.offset == 0 ? 0.70 : p.offset == 2 ? 0.32 : 0.53)),
        .size = size, .stretch = MPMIN(100, 100 * w / MPMAX(1, code < 256 ? size * 3 / 4 : size)),
    });
}

static void draw_line(struct dtv *b, struct mp_image *img, const struct cc_window *w,
                      int line, int width, int height)
{
    int n = mm_708_length(w), first = -1, last = -1, gaps = 0;
    for (int i = 0; i < n; i++) {
        if (w->cells[mm_708_cell(w, line, i)].code) {
            if (first < 0)
                first = i;
            last = i;
        }
    }
    if (first < 0)
        return;
    for (int i = first + 1; i < last; i++)
        gaps += w->cells[mm_708_cell(w, line, i)].code == ' ';
    int extra = n - (last - first + 1), align = w->style.justify;
    double shift = align ? -first + (align == 1 ? extra : align == 2 ? extra / 2.0 : 0) : 0;
    bool vertical = mm_708_vertical(w);
    int origin = mm_708_cell(w, line, 0);
    for (int i = first; i <= last; i++) {
        const struct cc_glyph *g = &w->cells[mm_708_cell(w, line, i)];
        if (!g->code)
            continue;
        double at = i + shift, span = 1;
        if (align == 3 && gaps && g->code == ' ' && i > first && i < last) {
            span += extra / (double)gaps;
            shift += span - 1;
        }
        double pos = w->style.print & 1 ? n - at - span : at;
        double col = vertical ? origin % CC_COLS : pos;
        double row = vertical ? pos : origin / CC_COLS;
        int x = lround(col * width / w->columns), y = lround(row * height / w->rows);
        int right = lround((col + (vertical ? 1 : span)) * width / w->columns);
        int bottom = lround((row + (vertical ? span : 1)) * height / w->rows);
        draw_letter(b, img, g, x, y, right - x, bottom - y);
    }
}

static void draw_window(struct dtv *b, const struct cc_window *w)
{
    struct mp_rect r = bounds(b, w);
    int width = r.x1 - r.x0, height = r.y1 - r.y0;
    struct mm_layer *layer = &b->windows[w->id];
    if (!mm_layer_new(layer, r.x0 - PAD, r.y0 - PAD, width + 2 * PAD, height + 2 * PAD))
        return;
    struct mp_image *img = layer->image;
    struct cc_style style = w->style;
    uint32_t c = color(style.border_color, 0);
    if (style.border == 4 || style.border == 5) {
        mm_rect(img, PAD + (style.border == 4 ? -4 : 4), PAD + 4, width, height, c);
    } else if (style.border >= 1 && style.border <= 3) {
        outline(img, 1, 1, width + 6, height + 6, 3, c, c);
        if (style.border != 3)
            outline(img, 1, 1, width + 6, height + 6, 3,
                    style.border == 1 ? 0x8cffffff : 0x8c000000,
                    style.border == 1 ? 0x8c000000 : 0x8cffffff);
    }
    mm_rect(img, PAD, PAD, width, height, color(style.fill, b->phase));
    mm_letters(b->painter, width, height);
    for (int i = 0; i < mm_708_lines(w); i++)
        draw_line(b, img, w, i, width, height);
    mm_paint_letters(b->painter, img, PAD);
}

static void compose(struct dtv *b, const struct cue *cue, double pts)
{
    int phase = cue->flashing && fmod(pts - cue->start, 1.0) >= 0.5;
    double step = cue->until > pts ? floor((pts - cue->start) * 30) : -1;
    if (b->rendered == cue->serial && b->phase == phase && b->animation == step)
        return;
    if (b->rendered != cue->serial || b->phase != phase) {
        b->phase = phase;
        for (int i = 0; i < CC_WINDOWS; i++) {
            const struct cc_window *w = &cue->screen->windows[i];
            if (mm_708_active(w, cue->start))
                draw_window(b, w);
            else
                mm_layer_free(&b->windows[i]);
        }
    }
    b->rendered = cue->serial;
    b->animation = step;
    b->version++;
    struct mp_rect r = {b->width, HEIGHT, 0, 0};
    for (int i = 0; i < CC_WINDOWS; i++) {
        struct mm_layer *l = &b->windows[i];
        if (!l->image)
            continue;
        r.x0 = MPMIN(r.x0, l->x);
        r.y0 = MPMIN(r.y0, l->y);
        r.x1 = MPMAX(r.x1, l->x + l->image->w);
        r.y1 = MPMAX(r.y1, l->y + l->image->h);
    }
    r.x0 = MPMAX(0, r.x0); r.y0 = MPMAX(0, r.y0);
    r.x1 = MPMIN(b->width, r.x1); r.y1 = MPMIN(HEIGHT, r.y1);
    if (!mm_layer_new(&b->picture, r.x0, r.y0, r.x1 - r.x0, r.y1 - r.y0))
        return;
    // Number zero has the highest priority. Composite each window's
    // resolved layer, including its transparency, before the next one.
    for (int priority = 7; priority >= 0; priority--) {
        for (int i = CC_WINDOWS - 1; i >= 0; i--) {
            const struct cc_window *w = &cue->screen->windows[i];
            const struct mm_layer *layer = &b->windows[i];
            if (w->priority != priority || !layer->image)
                continue;
            double f = mm_708_fraction(w, pts);
            if (f <= 0)
                continue;
            int x = 0, y = 0, right = layer->image->w, bottom = layer->image->h;
            unsigned alpha = 255;
            if (f < 1 && w->style.effect == 2) {
                switch (w->style.direction) {
                case 0: right = lround(right * f); break;
                case 1: x = lround(right * (1 - f)); break;
                case 2: bottom = lround(bottom * f); break;
                case 3: y = lround(bottom * (1 - f)); break;
                }
            } else {
                alpha = lround(f * 255);
            }
            mm_layer_add(&b->picture, layer, x, y, right, bottom, alpha);
        }
    }
    mm_layer_crop(&b->picture);
}

static void trim(struct dtv *b, int count)
{
    while (b->count > count)
        talloc_free(b->queue[--b->count].screen);
}

static void display(void *opaque, double pts, const struct cc_screen *screen)
{
    struct dtv *b = opaque;
    while (b->count && b->queue[b->count - 1].start >= pts)
        trim(b, b->count - 1);
    if (b->count == QUEUE) {
        talloc_free(b->queue[0].screen);
        memmove(b->queue, b->queue + 1, (QUEUE - 1) * sizeof(*b->queue));
        b->count--;
    }
    struct cue *cue = &b->queue[b->count++];
    *cue = (struct cue){ .start = pts, .serial = ++b->serial, .until = pts };
    int active = 0;
    for (int i = 0; i < CC_WINDOWS; i++) {
        const struct cc_window *w = &screen->windows[i];
        if (!mm_708_active(w, pts))
            continue;
        active++;
        if (mm_708_vertical(w))
            cue->flags |= MM_VERTICAL | MM_ANCHOR;
        if (w->end > pts || active > 1)
            cue->flags |= MM_ANCHOR;
        cue->until = MPMAX(cue->until, w->end);
        cue->flashing |= w->style.fill >> 6 == 1;
        for (int g = 0; !cue->flashing && g < CC_ROWS * CC_COLS; g++) {
            const struct cc_glyph *cell = &w->cells[g];
            if (cell->code)
                cue->flashing = cell->pen.fg >> 6 == 1 || cell->pen.bg >> 6 == 1;
        }
        struct mp_rect r = bounds(b, w);
        if (r.y0 >= HEIGHT / 2 && r.y1 - r.y0 <= HEIGHT / 3)
            cue->reserve = r.y1 - r.y0;
    }
    if (cue->flags)
        cue->reserve = 0;
    if (active)
        cue->screen = talloc_memdup(b, screen, sizeof(*screen));
}

static int current(struct dtv *b, double pts)
{
    for (int i = b->count - 1; i >= 0; i--)
        if (b->queue[i].start <= pts)
            return i;
    return -1;
}

static bool accepts(struct sd *sd, double pts)
{
    struct dtv *b = sd->priv;
    if (pts != MP_NOPTS_VALUE && b->stored > 2) {
        int remove = MPMIN(current(b, pts) - 1, b->stored - 2);
        if (remove > 0) {
            for (int i = 0; i < remove; i++)
                talloc_free(b->queue[i].screen);
            b->stored -= remove;
            b->count -= remove;
            memmove(b->queue, b->queue + remove, b->count * sizeof(*b->queue));
        }
    }
    return b->stored < LIVE;
}

static void decode(struct sd *sd, struct demux_packet *packet)
{
    struct dtv *b = sd->priv;
    double pts = MP_PTS_OR_DEF(packet->pts, packet->dts);
    if (pts == MP_NOPTS_VALUE || packet->len < 1 || packet->len > 31)
        return;
    trim(b, b->stored);
    mm_708_input(&b->receiver, pts, packet->buffer, packet->len, display, b);
    b->stored = b->count;
    if (b->receiver.delayed && b->receiver.held) {
        b->forecast = b->receiver;
        mm_708_tick(&b->forecast, INFINITY, display, b);
    }
}

static struct sd_times cue_times(struct sd *sd, double pts)
{
    struct dtv *b = sd->priv;
    int index = current(b, pts);
    struct sd_times result = { .start = MP_NOPTS_VALUE, .end = MP_NOPTS_VALUE };
    if (index >= 0 && b->queue[index].screen) {
        result.start = b->queue[index].start;
        if (index + 1 < b->count)
            result.end = b->queue[index + 1].start;
        const struct cue *cue = &b->queue[index];
        bool any = false;
        for (int i = 0; i < CC_WINDOWS; i++)
            any |= mm_708_active(&cue->screen->windows[i], pts);
        if (!any)
            result.start = result.end = MP_NOPTS_VALUE;
    }
    return result;
}

static struct sub_bitmaps *images(struct sd *sd, struct mp_osd_res dim, int format, double pts)
{
    struct dtv *b = sd->priv;
    int i = current(b, pts);
    double history = 0;
    if (i > 0 && !b->queue[i].screen && sd->layout_speed > 0) {
        double gap = ((pts - b->queue[i].start) * 1000 + 1) * sd->layout_speed;
        if (gap <= MM_GAP_MS) {
            history = gap;
            i--;
        }
    }
    if (i < 0 || !b->queue[i].screen)
        return NULL;
    const struct cue *cue = &b->queue[i];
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
        .video_color_space = true, .mm_cue = cue->serial, .mm_flags = cue->flags,
        .mm_history_ms = history, .mm_age_ms = (pts - cue->start) * 1000 * sd->layout_speed,
    };
    for (int j = i + 1; sd->layout_pair && j < b->count; j++) {
        struct cue *next = &b->queue[j];
        if (next->start > pts + MM_AHEAD_MS * 0.001 ||
            (!b->queue[j - 1].screen && next->start >= b->queue[j - 1].start + MM_GAP_MS * 0.001))
            break;
        result.mm_reserve = MPMAX(result.mm_reserve, next->reserve);
    }
    osd_rescale_bitmaps(&result, b->width, HEIGHT, dim, 0);
    result.mm_reserve = (result.mm_reserve * part.dh + part.h - 1) / part.h;
    result.change_id = b->drawn != b->version || b->x != part.x || b->y != part.y ||
                       b->dw != part.dw || b->dh != part.dh;
    if (!history) {
        b->drawn = b->version;
        b->x = part.x; b->y = part.y; b->dw = part.dw; b->dh = part.dh;
    }
    return sub_bitmaps_copy(NULL, &result);
}

static void reset(struct sd *sd)
{
    struct dtv *b = sd->priv;
    trim(b, 0);
    b->stored = b->rendered = b->drawn = 0;
    for (int i = 0; i < CC_WINDOWS; i++)
        mm_layer_free(&b->windows[i]);
    mm_layer_free(&b->picture);
    mm_708_reset(&b->receiver);
}

static void uninit(struct sd *sd)
{
    struct dtv *b = sd->priv;
    reset(sd);
    mm_painter_free(b->painter);
}

static int init(struct sd *sd)
{
    if (sd->codec->mm_cc_service <= MM_CC_DIGITAL)
        return -1;
    struct dtv *b = sd->priv = talloc_zero(sd, struct dtv);
    b->receiver.wide = sd->codec->mm_cc_wide;
    b->width = b->receiver.wide ? 1280 : 960;
    if (sd->lang && (!strcasecmp(sd->lang, "kor") || !strcasecmp(sd->lang, "ko") ||
                     !strncasecmp(sd->lang, "kor-", 4) || !strncasecmp(sd->lang, "ko-", 3)))
        b->receiver.korean = cc_kr;
    b->painter = mm_painter_new(sd);
    reset(sd);
    return b->painter ? 0 : -1;
}

const struct sd_functions sd_cea708 = {
    .name = "cea-708",
    .init = init,
    .decode = decode,
    .get_bitmaps = images,
    .get_times = cue_times,
    .accepts_packet = accepts,
    .reset = reset,
    .uninit = uninit,
};
