// SPDX-License-Identifier: GPL-3.0-or-later
#include <libavcodec/avcodec.h>
#include <libavutil/bprint.h>
#include <math.h>
#include <stdint.h>
#include <string.h>

#include "common/common.h"
#include "demux/stheader.h"
#include "mpv_talloc.h"
#include "options/options.h"
#include "sub/mpv_layout.h"
#include "sub/sd.h"
#include "document_render.h"

enum { SAMPLES = 32 };

struct sample {
    int64_t start, end, origin;
    unsigned serial;
    size_t bytes;
    struct mm_document *doc;
};

struct documents {
    bool file, sami, tx3g;
    unsigned channel;
    struct mm_tx3g_layout layout;
    struct mm_painter *painter;
    struct sample samples[SAMPLES];
    int count;
    size_t bytes;
    unsigned serial, rendered, drawn, cached_serial;
    int64_t cached_change, cached_tick;
    struct mm_layer picture;
    int width, height, x, y, dw, dh;
};

static int64_t milliseconds(double s)
{
    if (!isfinite(s)) return MM_DOC_FOREVER;
    return llround(MPCLAMP(s * 1000, -MM_DOC_FOREVER, MM_DOC_FOREVER));
}

static int current(struct documents *d, int64_t at)
{
    for (int i = d->count - 1; i >= 0; i--)
        if (d->samples[i].start <= at)
            return i;
    return -1;
}

static void discard(struct documents *d, int i)
{
    d->bytes -= d->samples[i].bytes;
    mm_doc_free(d->samples[i].doc);
    d->count--;
    memmove(d->samples + i, d->samples + i + 1, (d->count - i) * sizeof(*d->samples));
}

static bool accepts(struct sd *sd, double pts)
{
    struct documents *d = sd->priv;
    if (d->file)
        return true;
    if (pts != MP_NOPTS_VALUE) {
        int remove = current(d, milliseconds(pts)) - 1;
        while (remove-- > 0)
            discard(d, 0);
    }
    return d->count < SAMPLES && (d->count < 3 || d->bytes < 32 * 1024 * 1024);
}

static void decode(struct sd *sd, struct demux_packet *packet)
{
    struct documents *d = sd->priv;
    double pts = MP_PTS_OR_DEF(packet->pts, packet->dts);
    if (pts == MP_NOPTS_VALUE || d->count >= SAMPLES)
        return;
    if (d->file && d->count)
        return;
    int64_t start = milliseconds(pts);
    int64_t length = !d->file && packet->duration > 0 ? milliseconds(packet->duration) : MM_DOC_FOREVER;
    struct mm_document *doc = NULL;
    if (packet->len > 0 && packet->len <= MM_DOC_MAX) {
        if (d->tx3g)
            doc = mm_tx3g(sd->codec->extradata, sd->codec->extradata_size,
                          packet->buffer, packet->len, d->layout, length);
        else if (d->sami)
            doc = mm_sami(packet->buffer, packet->len);
        else
            doc = mm_ttml(packet->buffer, packet->len);
    }
    int index = current(d, start);
    if (index >= 0 && d->samples[index].start == start)
        discard(d, index);
    else
        index++;
    memmove(d->samples + index + 1, d->samples + index, (d->count - index) * sizeof(*d->samples));
    struct sample *s = &d->samples[index];
    // In stpp the TTML clock belongs to the track. A tx3g modifier clock,
    // by contrast, starts again at every sample presentation timestamp.
    *s = (struct sample){ .start = start, .end = start + length,
        .origin = d->tx3g || d->file ? start : 0, .serial = ++d->serial,
        .doc = doc, .bytes = doc ? doc->bytes : 0 };
    d->count++;
    d->bytes += s->bytes;
    if (doc && doc->duration < MM_DOC_FOREVER)
        packet->sub_duration = MPMAX(0., (MPMIN(s->end, s->origin + doc->duration) - start) * .001);
    if (!doc && !(d->tx3g && packet->len == 2 && !packet->buffer[0] && !packet->buffer[1]))
        MP_WARN(sd, "Ignoring invalid subtitle document at %.3f\n", pts);
}

static struct sample *frame_at(struct documents *d, int64_t at, struct mm_doc_frame *frame)
{
    int i = current(d, at);
    if (i < 0)
        return NULL;
    struct sample *s = &d->samples[i];
    int64_t end = i + 1 < d->count ? MPMIN(s->end, d->samples[i + 1].start) : s->end;
    if (!s->doc || at >= end) {
        *frame = (struct mm_doc_frame){ .start = at >= end ? end : s->start, .end = end };
        return NULL;
    }
    mm_doc_present(s->doc, d->channel, at - s->origin, frame);
    frame->start = MPMAX(frame->start + s->origin, s->start);
    frame->end = MPMIN(frame->end + s->origin, end);
    return frame->count ? s : NULL;
}

static struct sd_times times(struct sd *sd, double pts)
{
    struct sd_times result = { .start = MP_NOPTS_VALUE, .end = MP_NOPTS_VALUE };
    struct mm_doc_frame frame;
    if (pts != MP_NOPTS_VALUE && frame_at(sd->priv, milliseconds(pts), &frame)) {
        result.start = frame.start * .001;
        if (frame.end < MM_DOC_FOREVER)
            result.end = frame.end * .001;
    }
    return result;
}

static char *text(struct sd *sd, double pts, enum sd_text_type type)
{
    int64_t at = milliseconds(pts);
    struct mm_doc_frame frame;
    struct sample *s = frame_at(sd->priv, at, &frame);
    if (!s || type != SD_TEXT_TYPE_PLAIN)
        return NULL;
    int64_t t = at - s->origin;
    AVBPrint buffer;
    av_bprint_init(&buffer, 256, 1024 * 1024);
    for (unsigned i = 0; i < frame.count; i++) {
        const struct mm_doc_block *b = frame.blocks[i];
        bool newline = buffer.len != 0;
        for (const struct mm_doc_span *span = b->first; span; span = span->next) {
            if (t >= span->start && t < span->end && mm_doc_font_at(span, t).visible) {
                av_bprintf(&buffer, "%s%s", newline ? "\n" : "", span->text);
                newline = false;
            }
        }
    }
    char *result = buffer.len && av_bprint_is_complete(&buffer) ? talloc_strdup(NULL, buffer.str) : NULL;
    av_bprint_finalize(&buffer, NULL);
    return result;
}

static int reserve(const struct sample *s, unsigned channel,
                   int64_t at, int64_t until, int height)
{
    if (!s->doc)
        return 0;
    int64_t t = MPMAX(at, s->start);
    int result = 0;
    for (int n = 0; n < 4 && t <= until && t < s->end; n++) {
        struct mm_doc_frame f;
        mm_doc_present(s->doc, channel, t - s->origin, &f);
        double total = 0;
        for (unsigned j = 0; j < f.count; j++) {
            const struct mm_doc_block *b = f.blocks[j];
            if (b->image || b->box.positioned) continue;
            double size = 0;
            int lines = 1;
            for (const struct mm_doc_span *span = b->first; span; span = span->next) {
                size = MPMAX(span->font.size, size);
                for (const char *v = span->text; *v; v++)
                    lines += *v == '\n';
            }
            total += lines * MPMAX(b->box.line, size * 1.15);
        }
        result = MPMAX(result, (int)ceil(fmin(total / s->doc->height, 1.) * height));
        if (f.end + s->origin <= t || (!f.count && f.end + s->origin - t > MM_GAP_MS)) break;
        t = f.end + s->origin;
    }
    return result;
}

static struct sub_bitmaps *images(struct sd *sd, struct mp_osd_res dim, int format, double pts)
{
    (void)format;
    struct documents *d = sd->priv;
    int64_t at = milliseconds(pts);
    struct mm_doc_frame f = { .start = -MM_DOC_FOREVER };
    struct sample *s = frame_at(d, at, &f);
    double history = 0;
    if (!s && sd->layout_pair && sd->layout_speed > 0) {
        double gap = (at - f.start + 1) * sd->layout_speed;
        if (gap > 0 && gap <= MM_GAP_MS) {
            history = gap;
            at = f.start - 1;
            s = frame_at(d, at, &f);
        }
    }
    if (!s) {
        d->drawn = 0;
        return NULL;
    }
    int64_t tick = f.animate ? (at - s->origin) * 30 / 1000 : 0;
    if (s->serial != d->cached_serial || f.start != d->cached_change || tick != d->cached_tick) {
        d->cached_serial = s->serial;
        d->cached_change = f.start;
        d->cached_tick = tick;
        mm_document_render(d->painter, s->doc, &f, at - s->origin,
                           &d->picture, &d->width, &d->height);
        d->rendered++;
    }
    struct mp_image *img = d->picture.image;
    if (!img) {
        d->drawn = 0;
        return NULL;
    }
    bool vertical = false;
    for (unsigned i = 0; i < f.count; i++)
        vertical |= f.blocks[i]->box.writing != MM_HORIZONTAL;
    struct sub_bitmap part = {
        .bitmap = img->planes[0], .stride = img->stride[0], .w = img->w, .h = img->h,
        .x = d->picture.x, .y = d->picture.y, .dw = img->w, .dh = img->h,
    };
    struct sub_bitmaps result = {
        .format = SUBBITMAP_BGRA, .parts = &part, .num_parts = 1,
        .packed = img, .packed_w = img->w, .packed_h = img->h,
        .video_color_space = true,
        .mm_cue = (int)(s->serial * 2654435761u + f.blocks[0]->order),
        .mm_flags = (f.positioned ? MM_ANCHOR : MM_DIALOGUE) | (vertical ? MM_VERTICAL : 0),
        .mm_history_ms = history, .mm_age_ms = (at - f.start) * sd->layout_speed,
    };
    if (sd->layout_pair && !f.positioned && !history && sd->layout_speed > 0) {
        int64_t until = at + (int64_t)(MM_AHEAD_MS / sd->layout_speed);
        int64_t next = f.end;
        for (int i = s - d->samples; i < d->count && next <= until; i++) {
            if (d->samples[i].start - next > MM_GAP_MS) break;
            int h = reserve(&d->samples[i], d->channel, next, until, d->height);
            result.mm_reserve = MPMAX(result.mm_reserve, h);
            next = d->samples[i].end;
        }
    }
    osd_rescale_bitmaps(&result, d->width, d->height, dim, 0);
    result.mm_reserve = (result.mm_reserve * part.dh + part.h - 1) / part.h;
    result.change_id = d->drawn != d->rendered || d->x != part.x || d->y != part.y ||
                       d->dw != part.dw || d->dh != part.dh;
    if (!history) {
        d->drawn = d->rendered;
        d->x = part.x; d->y = part.y; d->dw = part.dw; d->dh = part.dh;
    }
    return sub_bitmaps_copy(NULL, &result);
}

static void reset(struct sd *sd)
{
    struct documents *d = sd->priv;
    mm_layer_free(&d->picture);
    d->cached_serial = d->drawn = 0;
    while (d->count)
        discard(d, d->count - 1);
}

static void uninit(struct sd *sd)
{
    struct documents *d = sd->priv;
    reset(sd);
    mm_painter_free(d->painter);
}

static int init(struct sd *sd)
{
    const struct mp_codec_params *c = sd->codec;
    const AVCodecParameters *par = c->lav_codecpar;
    bool tx = par && par->codec_id == AV_CODEC_ID_MOV_TEXT &&
              c->codec_tag == MKTAG('t', 'x', '3', 'g') && c->extradata_size >= 30;
    if (!c->mm_document_file && !tx && (!par || par->codec_id != AV_CODEC_ID_TTML))
        return -1;
    struct documents *d = sd->priv = talloc_zero(sd, struct documents);
    d->file = c->mm_document_file;
    d->channel = c->mm_document_channel;
    d->sami = d->file && !strcmp(c->codec, "sami");
    d->tx3g = tx;
    if (tx) {
        d->layout = (struct mm_tx3g_layout){
            .width = par->width, .height = par->height,
            .timescale = c->native_tb_num > 0 ? c->native_tb_den / c->native_tb_num : 0,
            .video_width = c->mm_parent_w, .video_height = c->mm_parent_h,
        };
        const AVPacketSideData *matrix = av_packet_side_data_get(par->coded_side_data,
            par->nb_coded_side_data, AV_PKT_DATA_DISPLAYMATRIX);
        if (matrix && matrix->size >= 9 * sizeof(int32_t)) {
            int32_t transform[9];
            memcpy(transform, matrix->data, sizeof(transform));
            d->layout.left = transform[6] / 65536;
            d->layout.top = transform[7] / 65536;
        }
        if (!d->layout.timescale) return -1;
    }
    d->painter = mm_painter_new(sd);
    return d->painter ? 0 : -1;
}

const struct sd_functions sd_documents = {
    .name = "timed-documents",
    .init = init,
    .decode = decode,
    .reset = reset,
    .accepts_packet = accepts,
    .get_text = text,
    .get_times = times,
    .get_bitmaps = images,
    .uninit = uninit,
};
