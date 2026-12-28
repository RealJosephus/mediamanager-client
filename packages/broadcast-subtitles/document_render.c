// SPDX-License-Identifier: GPL-3.0-or-later
#include <ass/ass.h>
#include <libavcodec/avcodec.h>
#include <libavutil/bprint.h>
#include <libswscale/swscale.h>
#include <math.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "common/common.h"
#include "document_render.h"

struct geometry { int x, y, w, h; };
struct script {
    const struct mm_doc_block *b;
    struct geometry clip;
    char *text, *background, *ruby;
    int x, y, w, h, line, spacing;
    int rotation, columns;
    double zoom;
};

static int bounded(double px)
{
    return lrint(fmax(-65536, fmin(65536, px)));
}

static void raster_png(struct mp_image *output, const struct mm_doc_png *png,
                       struct geometry box)
{
    if (box.w < 1 || box.h < 1 || box.w > 4096 || box.h > 4096 ||
        box.w * box.h > 8294400)
        return;
    const AVCodec *codec = avcodec_find_decoder(AV_CODEC_ID_PNG);
    if (!codec) return;
    AVCodecContext *ctx = avcodec_alloc_context3(codec);
    AVPacket *pkt = av_packet_alloc();
    AVFrame *frame = av_frame_alloc();
    struct SwsContext *sws = NULL;
    uint8_t *rgba = NULL;
    if (!ctx || !pkt || !frame || av_new_packet(pkt, png->bytes) < 0)
        goto done;
    ctx->max_pixels = 8294400;
    ctx->thread_count = 1;
    memcpy(pkt->data, png->data, png->bytes);
    if (avcodec_open2(ctx, codec, NULL) < 0 || avcodec_send_packet(ctx, pkt) < 0 ||
        avcodec_receive_frame(ctx, frame) < 0 || frame->width != (int)png->width ||
        frame->height != (int)png->height)
        goto done;
    sws = sws_getContext(frame->width, frame->height, frame->format, box.w, box.h,
                         AV_PIX_FMT_RGBA, SWS_BILINEAR, NULL, NULL, NULL);
    if (!sws) goto done;
    int stride[4] = {box.w * 4};
    rgba = av_malloc((size_t)stride[0] * box.h + AV_INPUT_BUFFER_PADDING_SIZE);
    uint8_t *planes[4] = {rgba};
    if (!rgba || sws_scale(sws, (const uint8_t *const *)frame->data, frame->linesize,
                           0, frame->height, planes, stride) != box.h)
        goto done;
    for (int y = MPMAX(0, -box.y); y < MPMIN(box.h, output->h - box.y); y++) {
        const uint8_t *src = rgba + y * stride[0];
        uint8_t *dst = output->planes[0] + (y + box.y) * output->stride[0];
        for (int x = MPMAX(0, -box.x); x < MPMIN(box.w, output->w - box.x); x++) {
            const uint8_t *p = src + x * 4;
            unsigned color = (unsigned)p[3] << 24 | p[0] << 16 | p[1] << 8 | p[2];
            mm_blend(dst + (x + box.x) * 4, color, 255);
        }
    }
done:
    av_free(rgba);
    sws_freeContext(sws);
    avcodec_free_context(&ctx);
    av_packet_free(&pkt);
    av_frame_free(&frame);
}

static const char *family(const char *v)
{
    if (!v || !*v || strlen(v) > 160 || strpbrk(v, "{}\\\n\r\t"))
        return "sans-serif";
    return v;
}

static unsigned bgr(uint32_t c)
{
    return (c & 255) << 16 | (c & 0xff00) | ((c >> 16) & 255);
}

static void properties(AVBPrint *out, struct mm_doc_font f, double scale, bool bg)
{
    uint32_t color = f.visible && !bg ? f.color : 0;
    uint32_t edge = f.visible ? bg ? f.background : f.edge_color : 0;
    int size = MPCLAMP(bounded(f.size * scale), 1, 2048);
    int line = bg ? 1 : MPCLAMP(bounded(f.outline * scale), 0, 100);
    av_bprintf(out, "{\\fn%s\\b%d\\i%d\\u%d\\s%d\\fs%d\\fscx%d\\fsp%d\\bord%d"
                    "\\1c&H%06X&\\1a&H%02X&\\3c&H%06X&\\3a&H%02X&}",
               family(f.family), f.bold, f.italic, f.underline, f.strike, size,
               bounded(100 * f.stretch), bounded(f.spacing * scale), line,
               bgr(color), 255 - (color >> 24), bgr(edge), 255 - (edge >> 24));
}

static void literal(AVBPrint *out, const char *text)
{
    for (const char *p = text; *p; p++) {
        if (*p == '{') av_bprintf(out, "\\{");
        else if (*p == '\\') av_bprintf(out, "\\\xe2\x81\xa0");
        else if (*p == '\n') av_bprintf(out, "\\N");
        else av_bprint_chars(out, *p, 1);
    }
}

static char *script(const struct mm_doc_block *b, double scale, int64_t at,
                    bool bg, bool annotation)
{
    AVBPrint event;
    av_bprint_init(&event, 512, 1024 * 1024);
    enum mm_alignment text = b->box.text;
    int align = text == MM_CENTER ? 8 : (text == MM_END) != b->box.rtl ? 9 : 7;
    av_bprintf(&event, "{\\an%d\\q%d\\shad0}", align, b->box.wrap ? 1 : 2);
    if (b->box.rtl)
        av_bprintf(&event, "\xe2\x80\x8f");
    bool present = false;
    for (const struct mm_doc_span *span = b->first; span; span = span->next) {
        if (at < span->start || at >= span->end)
            continue;
        const struct mm_doc_span *s = annotation ? span->ruby : span;
        if (!s || at < s->start || at >= s->end)
            continue;
        struct mm_doc_font font = mm_doc_font_at(s, at);
        properties(&event, font, annotation ? scale / 2 : scale, bg);
        literal(&event, s->text);
        present |= !bg || font.background >> 24;
    }
    char *value = NULL;
    bool complete = av_bprint_is_complete(&event);
    if (av_bprint_finalize(&event, complete && present ? &value : NULL) < 0)
        return NULL;
    return value;
}

static void blend_ass(struct mp_image *output, const ASS_Image *layer,
                      int x, int y, struct geometry clip)
{
    int left = MPMAX(0, clip.x), right = MPMIN(output->w, clip.x + clip.w);
    int top = MPMAX(0, clip.y), bottom = MPMIN(output->h, clip.y + clip.h);
    for (; layer; layer = layer->next) {
        uint32_t color = layer->color >> 8 | (uint32_t)(255 - (layer->color & 255)) << 24;
        int x0 = layer->dst_x + x, y0 = layer->dst_y + y;
        for (int j = MPMAX(top, y0); j < MPMIN(bottom, y0 + layer->h); j++) {
            uint8_t *row = output->planes[0] + j * output->stride[0];
            const uint8_t *coverage = layer->bitmap + (j - y0) * layer->stride;
            for (int i = MPMAX(left, x0); i < MPMIN(right, x0 + layer->w); i++)
                mm_blend(row + 4 * i, color, coverage[i - x0]);
        }
    }
}

static int offset(enum mm_alignment a, int remaining)
{
    return a == MM_CENTER ? remaining / 2 : a == MM_END ? remaining : 0;
}

static double progress(const struct mm_doc_block *b, int64_t at)
{
    bool enter = b->scroll & 32, exit = b->scroll & 64;
    int64_t span = b->end - b->start, time = at - b->start;
    if (span <= b->delay || (!enter && !exit))
        return 0;
    double moving = (double)(span - b->delay) / (enter && exit ? 2 : 1);
    if (enter && time < moving)
        return MPMAX(-1., time / moving - 1);
    if (exit)
        return MPCLAMP((time - span + moving) / moving, 0., 1.);
    return 0;
}

static unsigned scalar(const uint8_t **text)
{
    unsigned v = *(*text)++;
    if (v < 128) return v;
    int n = v < 224 ? 1 : v < 240 ? 2 : 3;
    v &= 0x7f >> (n + 1);
    while (n-- && **text)
        v = (v << 6) | (*(*text)++ & 63);
    return v;
}

enum { MAX_COLUMNS = 512 };
struct column { int height, width; };

// Measure first so alignment is per column, including explicit breaks and
// changes of font size. Upright CJK and combined digits share an em cell.
static void upright(struct mm_painter *p, struct script *r, int64_t at, struct mp_image *output)
{
    struct column columns[MAX_COLUMNS] = {0};
    struct mm_layer canvas = {0};
    if (output && !mm_layer_new(&canvas, r->clip.x, r->clip.y, r->clip.w, r->clip.h))
        return;
    if (output)
        mm_letters(p, r->clip.w, r->clip.h);
    int direction = r->b->box.writing == MM_VERTICAL_LR ? 1 : -1;
    for (int pass = 0; pass <= !!output; pass++) {
        int col = 0, x = r->x - r->clip.x, height = 0;
        if (direction < 0) x += r->w;
        unsigned glyphs = 0;
        for (const struct mm_doc_span *s = r->b->first; s; s = s->next) {
            if (at < s->start || at >= s->end)
                continue;
            struct mm_doc_font f = mm_doc_font_at(s, at);
            int size = MPCLAMP(bounded(f.size * r->zoom), 1, 2048);
            int line = r->b->box.line > 0 ? bounded(r->b->box.line * r->zoom) : size + (size + 5) / 6;
            line = MPCLAMP(line, 1, 4096);
            const uint8_t *text = (const uint8_t *)s->text;
            int first_y = -1;
            while (*text && glyphs++ < 4096) {
                unsigned c = scalar(&text);
                bool sideways = !f.upright && !f.combine && c >= 33 && c < 0x2e80;
                bool pair = f.combine && c >= '0' && c <= '9' && *text >= '0' && *text <= '9';
                int advance = MPMAX(1, bounded(size * (sideways ? .72 : 1.) + f.spacing * r->zoom));
                if (c == '\n' || (r->b->box.wrap && height && height + advance > r->clip.h)) {
                    if (col + 1 >= MAX_COLUMNS)
                        break;
                    if (!pass && !columns[col].width) columns[col].width = line;
                    x += direction * columns[col++].width;
                    height = 0;
                    first_y = -1;
                    if (c == '\n') continue;
                }
                if (!pass) {
                    columns[col].width = MPMAX(columns[col].width, line);
                    columns[col].height = height + advance;
                } else if (f.visible) {
                    int cx = x + direction * columns[col].width / 2;
                    int y = r->y - r->clip.y + height +
                        offset(r->b->box.text, r->clip.h - columns[col].height);
                    if (first_y < 0) first_y = y;
                    mm_rect(canvas.image, cx - line / 2, y, line, advance, f.background);
                    struct mm_letter letter = {
                        .code = c, .fg = f.color, .edge_color = f.edge_color, .x = cx, .y = y + advance / 2,
                        .size = size, .stretch = bounded(100 * f.stretch), .edge = f.outline > 0 ? 3 : 0,
                        .bold = f.bold, .italic = f.italic, .underline = f.underline, .strike = f.strike,
                        .font = family(f.family), .rotation = sideways ? -90 : 0,
                    };
                    if (pair) {
                        letter.x -= size / 4;
                        letter.stretch /= 2;
                        mm_letter(p, letter);
                        letter.x += size / 2;
                        letter.code = *text;
                    }
                    mm_letter(p, letter);
                }
                if (pair) text++;
                height += advance;
            }
            if (pass && s->ruby && first_y >= 0 && at >= s->ruby->start && at < s->ruby->end) {
                struct mm_doc_font rf = mm_doc_font_at(s->ruby, at);
                const uint8_t *ruby = (const uint8_t *)s->ruby->text;
                for (int j = 0; *ruby && j < 256; j++) {
                    mm_letter(p, (struct mm_letter){
                        .code = scalar(&ruby), .font = family(rf.family), .size = MPMAX(1, size / 2),
                        .stretch = 100, .fg = rf.color, .x = x + direction * columns[col].width / 2 -
                            direction * s->ruby_position * size * 3 / 4,
                        .y = first_y + size / 4 + j * size / 2,
                    });
                }
            }
        }
        if (!pass) {
            r->columns = col + 1;
            r->w = r->h = 0;
            for (int i = 0; i <= col; i++) {
                r->w += columns[i].width;
                r->h = MPMAX(r->h, columns[i].height);
            }
        }
    }
    if (output) {
        mm_paint_letters(p, canvas.image, 0);
        struct mm_layer dst = { .image = output };
        mm_layer_add(&dst, &canvas, 0, 0, r->clip.w, r->clip.h, 255);
        mm_layer_free(&canvas);
    }
}

static bool measure(struct mm_painter *p, struct script *s, int64_t at)
{
    const struct mm_doc_block *b = s->b;
    if (b->box.writing != MM_HORIZONTAL) {
        upright(p, s, at, NULL);
        return s->w > 0;
    }
    s->text = script(b, s->zoom, at, false, false);
    if (!s->text)
        return false;
    bool ruby = false, fill = false;
    int font = 1;
    for (const struct mm_doc_span *span = b->first; span; span = span->next) {
        if (at < span->start || at >= span->end)
            continue;
        struct mm_doc_font f = mm_doc_font_at(span, at);
        font = MPMAX(font, bounded(f.size * s->zoom));
        fill |= (f.background >> 24) != 0;
        ruby |= span->ruby != NULL;
    }
    if (fill) s->background = script(b, s->zoom, at, true, false);
    if (ruby) s->ruby = script(b, s->zoom, at, false, true);
    s->line = MPCLAMP(b->box.line ? bounded(b->box.line * s->zoom) : font, 1, 2048);
    s->spacing = MPCLAMP(s->line - font, -512, 2048);
    ASS_Image *layer = mm_shape(p, s->clip.w, s->clip.h, s->text, s->spacing, false);
    int left = s->clip.w, right = 0, bottom = 0;
    for (; layer; layer = layer->next) {
        left = MPMIN(left, layer->dst_x);
        right = MPMAX(right, layer->dst_x + layer->w);
        bottom = MPMAX(bottom, layer->dst_y + layer->h);
    }
    s->x = left;
    s->w = MPMAX(0, right - left);
    s->h = MPMAX(s->line, bottom) + (s->ruby ? s->line / 2 : 0);
    return true;
}

static struct geometry geometry(struct mm_doc_geometry b, double scale, bool content)
{
    struct geometry clip = { bounded(b.x * scale), bounded(b.y * scale),
        bounded(b.w * scale), bounded(b.h * scale) };
    if (content) {
        clip.x += bounded(b.padding[3] * scale);
        clip.y += bounded(b.padding[0] * scale);
        clip.w -= bounded((b.padding[1] + b.padding[3]) * scale);
        clip.h -= bounded((b.padding[0] + b.padding[2]) * scale);
    }
    clip.w = MPCLAMP(clip.w, 0, 1920);
    clip.h = MPCLAMP(clip.h, 0, 1080);
    return clip;
}

static bool same_region(const struct script *a, const struct script *b)
{
    const char *one = a->b->region, *two = b->b->region;
    return a->b->box.writing == b->b->box.writing &&
           a->b->box.block == b->b->box.block && a->b->box.z == b->b->box.z &&
           a->clip.x == b->clip.x && a->clip.y == b->clip.y && a->clip.w == b->clip.w && a->clip.h == b->clip.h &&
           (one == two || (one && two && !strcmp(one, two)));
}

static void paint(struct mm_painter *p, struct script *r, int64_t at, struct mp_image *output)
{
    const struct mm_doc_block *b = r->b;
    double factor = progress(b, at);
    int direction = (b->scroll >> 7) & 3;
    factor *= direction < 2 ? -1 : 1;
    bool vertical = b->box.writing != MM_HORIZONTAL;
    int x = vertical ? r->x : r->clip.x, y = r->y;
    if (direction == 1 || direction == 3) {
        int start = vertical ? x : x + r->x;
        int distance = factor < 0 ? start + r->w - r->clip.x : r->clip.x + r->clip.w - start;
        x += bounded(factor * distance);
    } else {
        int distance = factor < 0 ? y + r->h - r->clip.y : r->clip.y + r->clip.h - y;
        y += bounded(factor * distance);
    }
    if (vertical) {
        r->x = x;
        r->y = y;
        upright(p, r, at, output);
        return;
    }
    struct geometry clip = b->box.clip ? r->clip : (struct geometry){0, 0, output->w, output->h};
    int note = r->ruby ? r->line / 2 : 0;
    bool after = false;
    for (const struct mm_doc_span *span = b->first; note && span; span = span->next) {
        if (span->ruby) {
            after = span->ruby_position < 0;
            break;
        }
    }
    int top = y + (after ? 0 : note);
    if (r->background)
        blend_ass(output, mm_shape(p, r->clip.w, r->clip.h, r->background, r->spacing, true), x, top, clip);
    blend_ass(output, mm_shape(p, r->clip.w, r->clip.h, r->text, r->spacing, false), x, top, clip);
    if (r->ruby)
        blend_ass(output, mm_shape(p, r->clip.w, r->clip.h, r->ruby, 0, false),
                  x, y + (after ? r->h - note : 0), clip);
}

bool mm_document_render(struct mm_painter *p, const struct mm_document *d,
                        const struct mm_doc_frame *frame, int64_t at,
                        struct mm_layer *out, int *width, int *height)
{
    double zoom = fmin(1920. / d->width, 1080. / d->height);
    *width = MPCLAMP(bounded(d->width * zoom), 1, 1920);
    *height = MPCLAMP(bounded(d->height * zoom), 1, 1080);
    mm_layer_free(out);
    if (!frame->count || !mm_layer_new(out, 0, 0, *width, *height))
        return false;
    struct script scripts[MM_DOC_LAYERS] = {0};
    unsigned shown = 0;
    size_t raster = 0, characters = 0;
    bool valid = true;
    for (unsigned i = 0; i < frame->count; i++) {
        struct script *s = &scripts[i];
        const struct mm_doc_block *b = frame->blocks[i];
        s->b = b;
        s->zoom = zoom;
        s->clip = geometry(b->box, zoom, true);
        characters += b->chars;
        if (b->image) raster += b->image->width * b->image->height;
        if (characters > 131072 || raster > 16777216) {
            valid = false;
            break;
        }
        if (s->clip.w && s->clip.h && b->first && measure(p, s, at))
            shown++;
    }
    for (unsigned i = 0; valid && i < frame->count; i++) {
        struct script *s = &scripts[i];
        const struct mm_doc_block *b = s->b;
        struct geometry full = geometry(b->box, zoom, false);
        bool first = true;
        int total = 0, before = 0;
        bool vertical = b->box.writing != MM_HORIZONTAL;
        for (unsigned j = 0; j < frame->count; j++) {
            struct script *other = &scripts[j];
            if (!same_region(s, other)) continue;
            if (j < i && other->b->box.fill == b->box.fill)
                first = false;
            if (!shown) continue;
            int size = vertical ? other->w : other->h;
            total += size;
            if (j < i) before += size;
        }
        if (first && b->box.fill)
            mm_rect(out->image, full.x, full.y, full.w, full.h, b->box.fill);
        if (b->image)
            raster_png(out->image, b->image, full);
        if (!s->text && !s->columns)
            continue;
        if (vertical) {
            int dx = before + offset(b->box.block, s->clip.w - total);
            s->x = s->clip.x + (b->box.writing == MM_VERTICAL_RL ? s->clip.w - s->w - dx : dx);
            s->y = s->clip.y;
        } else {
            s->y = s->clip.y + before + offset(b->box.block, s->clip.h - total);
        }
        paint(p, s, at, out->image);
    }
    for (unsigned i = 0; i < frame->count; i++) {
        av_free(scripts[i].text);
        av_free(scripts[i].background);
        av_free(scripts[i].ruby);
    }
    if (!valid) {
        mm_layer_free(out);
        return false;
    }
    return mm_layer_crop(out);
}
