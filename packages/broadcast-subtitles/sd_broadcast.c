// SPDX-License-Identifier: GPL-3.0-or-later
// A TS subtitle PID is a transport, not a displayed page. Each selected
// service has a separate decoder and an immutable queue on the media clock.
#include <math.h>
#include <stdint.h>
#include <string.h>
#include <strings.h>

#include "common/common.h"
#include "demux/stheader.h"
#include "mpv_talloc.h"
#include "options/options.h"
#include "sub/mpv_layout.h"
#include "sub/sd.h"
#include "video/mp_image.h"
#include "mm_vbi.h"
#include "cc_transport.h"

enum { QUEUE = 8 };

struct picture {
    struct mp_image *pixels;
    int x, y;
};

struct cue {
    struct picture image[2];
    bool flashing;
    double start;
    unsigned serial;
};

struct broadcast {
    struct mm_vbi *decoder;
    uint8_t *line;
    int page, region, channel, w, h;
    bool ready;
    struct cue queue[QUEUE];
    int count;
    unsigned serial, drawn;
    int x, y, dw, dh;
};

static int default_region(const char *lang)
{
    static const struct { const char *code; int region; } regions[] = {
        {"pol", 8}, {"tur", 16}, {"hrv", 24}, {"slv", 24}, {"ron", 24}, {"rum", 24},
        {"rus", 32}, {"ukr", 32}, {"bul", 32}, {"srp", 32}, {"est", 32},
        {"lav", 32}, {"lit", 32}, {"ell", 48}, {"gre", 48}, {"ara", 64}, {"heb", 80},
    };
    for (int i = 0; lang && i < MP_ARRAY_SIZE(regions); i++)
        if (!strcasecmp(lang, regions[i].code))
            return regions[i].region;
    return 0;
}

static void free_cue(struct cue *cue)
{
    for (int i = 0; i < 2; i++)
        talloc_free(cue->image[i].pixels);
}

static void clear(struct broadcast *b)
{
    while (b->count)
        free_cue(&b->queue[--b->count]);
    b->drawn = 0;
    b->line = NULL;
}

static void reset(struct sd *sd)
{
    struct broadcast *b = sd->priv;
    clear(b);
    if (b->channel) {
        b->ready = mm_vbi_open_channel(b->decoder, b->channel);
    } else {
        b->line = mm_vbi_open_page(b->decoder, b->page, b->region);
        b->ready = b->line != NULL;
    }
}

static void uninit(struct sd *sd)
{
    struct broadcast *b = sd->priv;
    clear(b);
    mm_vbi_free(b->decoder);
    b->decoder = NULL;
}

static int init(struct sd *sd)
{
    int channel = sd->codec->mm_cc_service;
    if (!sd->codec->mm_teletext_page && !(channel >= 1 && channel <= MM_CC_DIGITAL))
        return -1;
    struct broadcast *b = sd->priv = talloc_zero(sd, struct broadcast);
    b->page = sd->codec->mm_teletext_page;
    b->region = default_region(sd->lang);
    b->channel = channel;
    b->w = channel ? 544 : 480;
    b->h = channel ? 390 : 250;
    b->decoder = mm_vbi_new();
    if (!b->decoder)
        return -1;
    reset(sd);
    if (!b->ready) {
        uninit(sd);
        return -1;
    }
    return 0;
}

// Keep transparent pixels inside the crop. mpv takes premultiplied BGRA,
// while the Teletext palette uses straight ABGR packed into a 32-bit word.
static bool snapshot(struct broadcast *b, bool visible, struct picture *result)
{
    uint32_t *runs = mm_vbi_draw_page(b->decoder, visible);
    unsigned length = mm_vbi_run_length(b->decoder);
    int left = b->w, top = b->h, right = 0, bottom = 0;
    int pos = 0;
    for (unsigned i = 0; i < length; i += 2) {
        int next = pos + runs[i];
        if (runs[i + 1] >> 24) {
            for (int at = pos; at < next; ) {
                int x = at % b->w, y = at / b->w;
                int n = MPMIN(next - at, b->w - x);
                left = MPMIN(left, x); top = MPMIN(top, y);
                right = MPMAX(right, x + n); bottom = MPMAX(bottom, y + 1);
                at += n;
            }
        }
        pos = next;
    }
    if (left >= right)
        return true;
    struct mp_image *pixels = mp_image_alloc(IMGFMT_BGRA, right - left, bottom - top);
    if (!pixels)
        return false;
    *result = (struct picture){ pixels, left, top };
    pos = 0;
    for (unsigned i = 0; i < length; i += 2) {
        uint32_t color = runs[i + 1];
        int alpha = color >> 24, next = pos + runs[i];
        for (int at = pos; at < next; ) {
            int x = at % b->w, y = at / b->w;
            int n = MPMIN(next - at, b->w - x);
            if (y >= top && y < bottom) {
                uint8_t *row = pixels->planes[0] + (y - top) * pixels->stride[0];
                for (int j = MPMAX(x, left); j < MPMIN(x + n, right); j++) {
                    uint8_t *p = row + (j - left) * 4;
                    p[0] = ((color >> 16 & 255) * alpha + 127) / 255;
                    p[1] = ((color >> 8 & 255) * alpha + 127) / 255;
                    p[2] = ((color & 255) * alpha + 127) / 255;
                    p[3] = alpha;
                }
            }
            at += n;
        }
        pos = next;
    }
    return true;
}

static bool accepts_packet(struct sd *sd, double pts)
{
    struct broadcast *b = sd->priv;
    return b->count < QUEUE || (pts != MP_NOPTS_VALUE && b->queue[1].start <= pts);
}

static int page_update(struct broadcast *b, struct demux_packet *packet)
{
    const uint8_t *data = packet->buffer;
    if (packet->len < 3 || !((data[0] >= 0x10 && data[0] <= 0x1f) ||
          (data[0] >= 0x99 && data[0] <= 0x9b)))
        return 0;
    for (int i = 1; i <= packet->len - 2; ) {
        int type = data[i++], len = data[i++];
        if (len > packet->len - i)
            break;
        if ((type == 2 || type == 3) && len == 44 && data[i + 1] == 0xe4) {
            memcpy(b->line, data + i + 2, 42);
            mm_vbi_put_line(b->decoder);
        }
        i += len;
    }
    return mm_vbi_finish_page(b->decoder);
}

static void decode(struct sd *sd, struct demux_packet *packet)
{
    struct broadcast *b = sd->priv;
    double pts = MP_PTS_OR_DEF(packet->pts, packet->dts);
    if (!b->ready || pts == MP_NOPTS_VALUE)
        return;
    int status;
    if (b->channel) {
        for (int i = 0; i + 1 < packet->len; i += 2)
            mm_vbi_put_pair(b->decoder, packet->buffer[i], packet->buffer[i + 1], pts * 1000);
        status = mm_vbi_finish_channel(b->decoder);
    } else {
        status = page_update(b, packet);
    }
    if (!status)
        return;
    struct cue cue = {.start = pts, .serial = ++b->serial, .flashing = status == 2};
    if (!snapshot(b, true, &cue.image[0]) ||
        (cue.flashing && !snapshot(b, false, &cue.image[1]))) {
        free_cue(&cue);
        return;
    }
    while (b->count && b->queue[b->count - 1].start >= pts)
        free_cue(&b->queue[--b->count]);
    if (b->count == QUEUE) {
        free_cue(&b->queue[0]);
        memmove(b->queue, b->queue + 1, (QUEUE - 1) * sizeof(struct cue));
        b->count--;
    }
    b->queue[b->count++] = cue;
}

static int current(struct broadcast *b, double pts)
{
    for (int i = b->count - 1; i >= 0; --i)
        if (b->queue[i].start <= pts)
            return i;
    return -1;
}

static struct sd_times get_times(struct sd *sd, double pts)
{
    struct broadcast *b = sd->priv;
    int i = current(b, pts);
    struct sd_times result = { .start = MP_NOPTS_VALUE, .end = MP_NOPTS_VALUE };
    if (i >= 0 && b->queue[i].image[0].pixels) {
        result.start = b->queue[i].start;
        if (i + 1 < b->count)
            result.end = b->queue[i + 1].start;
    }
    return result;
}

static struct sub_bitmaps *get_bitmaps(struct sd *sd, struct mp_osd_res d,
                                        int format, double pts)
{
    struct broadcast *b = sd->priv;
    int i = current(b, pts);
    double history_ms = 0;
    if (i > 0 && sd->layout_speed > 0 && !b->queue[i].image[0].pixels) {
        double gap = ((pts - b->queue[i].start) * 1000 + 1) * sd->layout_speed;
        if (gap <= MM_GAP_MS) {
            history_ms = gap;
            i--;
        }
    }
    if (i < 0)
        return NULL;
    struct cue *cue = &b->queue[i];
    int phase = cue->flashing && fmod(pts - cue->start, 1.0) >= 0.5;
    struct picture *pic = &cue->image[phase];
    struct mp_image *image = pic->pixels;
    if (!image) {
        b->drawn = 0;
        return NULL;
    }
    struct sub_bitmap part = {
        .bitmap = image->planes[0], .stride = image->stride[0],
        .x = pic->x, .y = pic->y, .w = image->w, .h = image->h,
        .dw = image->w, .dh = image->h,
    };
    struct sub_bitmaps result = {
        .format = SUBBITMAP_BGRA, .parts = &part, .num_parts = 1,
        .packed = image, .packed_w = image->w, .packed_h = image->h,
        .video_color_space = true, .mm_cue = (int)cue->serial,
        .mm_history_ms = history_ms, .mm_age_ms = (pts - cue->start) * 1000 * sd->layout_speed,
    };
    if (sd->layout_pair) {
        for (int j = i + 1; j < b->count; ++j) {
            struct cue *next = &b->queue[j];
            if (next->start > pts + MM_AHEAD_MS * 0.001)
                break;
            if (!b->queue[j - 1].image[0].pixels &&
                next->start >= b->queue[j - 1].start + MM_GAP_MS * 0.001)
                break;
            struct picture *p = &next->image[0];
            if (p->pixels && p->pixels->h <= b->h / 3 && p->y + p->pixels->h / 2 >= b->h / 2)
                result.mm_reserve = MPMAX(result.mm_reserve, p->pixels->h);
        }
    }
    osd_rescale_bitmaps(&result, b->w, b->h, d, 0);
    if (result.mm_reserve > 0)
        result.mm_reserve = (result.mm_reserve * part.dh + part.h - 1) / part.h;
    unsigned key = cue->serial * 2 + phase;
    result.change_id = b->drawn != key || b->x != part.x || b->y != part.y ||
                       b->dw != part.dw || b->dh != part.dh;
    if (!history_ms) {
        b->drawn = key;
        b->x = part.x; b->y = part.y; b->dw = part.dw; b->dh = part.dh;
    }
    return sub_bitmaps_copy(NULL, &result);
}

const struct sd_functions sd_broadcast = {
    .name = "broadcast",
    .init = init,
    .decode = decode,
    .get_bitmaps = get_bitmaps,
    .get_times = get_times,
    .accepts_packet = accepts_packet,
    .reset = reset,
    .uninit = uninit,
};
