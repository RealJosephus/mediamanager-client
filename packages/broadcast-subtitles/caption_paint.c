// SPDX-License-Identifier: GPL-3.0-or-later
#include <ass/ass.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "common/common.h"
#include "mpv_talloc.h"
#include "options/options.h"
#include "sub/ass_mp.h"
#include "sub/sd.h"
#include "caption_paint.h"

struct mm_painter {
    ASS_Library *library;
    ASS_Renderer *renderer;
    ASS_Track *track;
    int style;
};

void mm_painter_free(struct mm_painter *p)
{
    if (!p)
        return;
    if (p->track)
        ass_free_track(p->track);
    if (p->renderer)
        ass_renderer_done(p->renderer);
    if (p->library)
        ass_library_done(p->library);
    talloc_free(p);
}

struct mm_painter *mm_painter_new(struct sd *sd)
{
    struct mm_painter *p = talloc_zero(sd, struct mm_painter);
    p->library = mp_ass_init(sd->global, sd->opts->sub_style, sd->log);
    if (!p->library) {
        talloc_free(p);
        return NULL;
    }
    mm_ass_add_fonts(sd, p->library);
    p->renderer = ass_renderer_init(p->library);
    p->track = ass_new_track(p->library);
    if (!p->renderer || !p->track || (p->style = ass_alloc_style(p->track)) < 0) {
        mm_painter_free(p);
        return NULL;
    }
    mp_ass_configure_fonts(p->renderer, sd->opts->sub_style, sd->global, sd->log);
    ass_set_pixel_aspect(p->renderer, 1.0);
    ass_set_cache_limits(p->renderer, 1024, 8);
    p->track->track_type = TRACK_TYPE_ASS;
    p->track->Timer = 100;
    p->track->WrapStyle = 2;
    p->track->ScaledBorderAndShadow = true;
    ASS_Style *s = &p->track->styles[p->style];
    s->Name = strdup("Broadcast");
    s->FontName = strdup("sans-serif");
    s->FontSize = 32;
    s->Alignment = 10;
    s->PrimaryColour = 0xffffff00;
    s->ScaleX = s->ScaleY = 1;
    s->BorderStyle = 1;
    s->Encoding = -1;
    return p;
}

void mm_letters(struct mm_painter *p, int width, int height)
{
    ass_flush_events(p->track);
    p->track->styles[p->style].BorderStyle = 1;
    ass_set_line_spacing(p->renderer, 0);
    p->track->PlayResX = width;
    p->track->PlayResY = height;
    ass_set_frame_size(p->renderer, width, height);
}

// Returned glyphs belong to the renderer until the next shaping call.
ASS_Image *mm_shape(struct mm_painter *p, int width, int height,
                    const char *event, double spacing, bool background)
{
    mm_letters(p, width, height);
    ass_set_line_spacing(p->renderer, spacing);
    p->track->styles[p->style].BorderStyle = background ? 3 : 1;
    int id = ass_alloc_event(p->track);
    if (id < 0)
        return NULL;
    ASS_Event *e = &p->track->events[id];
    e->Style = p->style;
    e->ReadOrder = id;
    e->Start = 0;
    e->Duration = 1000;
    e->Text = strdup(event);
    if (!e->Text)
        return NULL;
    return ass_render_frame(p->renderer, p->track, 0, NULL);
}

static unsigned bgr(uint32_t c)
{
    return (c & 255) << 16 | (c & 0xff00) | ((c >> 16) & 255);
}

static void letter(struct mm_painter *p, struct mm_letter l, int dx, int dy,
                   uint32_t color, int stroke)
{
    int i = ass_alloc_event(p->track);
    if (i < 0)
        return;
    ASS_Event *e = &p->track->events[i];
    e->Style = p->style;
    e->ReadOrder = i;
    e->Start = 0;
    e->Duration = 1000;
    char text[512];
    bstr glyph = {0};
    // An on-air character cannot open a libass tag or an escape sequence.
    if (l.code == '{')
        mp_append_utf8_bstr(NULL, &glyph, '\\');
    if (l.code == 0x33c4) {
        mp_append_utf8_bstr(NULL, &glyph, 'C');
        mp_append_utf8_bstr(NULL, &glyph, 'C');
    } else {
        mp_append_utf8_bstr(NULL, &glyph, l.code);
    }
    if (l.code == '\\')
        mp_append_utf8_bstr(NULL, &glyph, 0x2060);
    snprintf(text, sizeof(text),
        "{\\an5\\pos(%d,%d)\\fn%s\\b%d\\i%d\\u%d\\s%d\\frz%d\\fs%d\\fscx%d\\shad0\\bord%d"
        "\\1c&H%06X&\\1a&H%02X&\\3c&H%06X&\\3a&H%02X&}%.*s",
        l.x + dx, l.y + dy, l.font, l.bold, l.italic, l.underline, l.strike,
        l.rotation, l.size, l.stretch, stroke,
        bgr(color), 255 - (color >> 24), bgr(l.edge_color), 255 - (l.edge_color >> 24),
        BSTR_P(glyph));
    e->Text = strdup(text);
    talloc_free(glyph.start);
}

void mm_letter(struct mm_painter *p, struct mm_letter l)
{
    if (!(l.fg >> 24) || !l.code)
        return;
    if (l.edge == 1 || l.edge == 2) {
        int d = l.edge == 1 ? 1 : -1;
        letter(p, l, d, d, l.edge_color, 0);
        letter(p, l, -d, -d, 0xb3ffffff, 0);
    } else if (l.edge == 4 || l.edge == 5) {
        letter(p, l, l.edge == 4 ? -2 : 2, 2, l.edge_color, 0);
    }
    letter(p, l, 0, 0, l.fg, l.edge == 3 ? MPMAX(1, l.size / 16) : 0);
}

static inline unsigned scale(unsigned v, unsigned alpha)
{
    return (v * alpha + 127) / 255;
}

void mm_blend(uint8_t *pixel, uint32_t color, unsigned coverage)
{
    unsigned a = scale(color >> 24, coverage);
    for (int c = 0; c < 3; c++)
        pixel[c] = (pixel[c] * (255 - a) + (color >> (8 * c) & 255) * a + 127) / 255;
    pixel[3] = a + scale(pixel[3], 255 - a);
}

void mm_paint_letters(struct mm_painter *p, struct mp_image *image, int inset)
{
    ASS_Image *layer = ass_render_frame(p->renderer, p->track, 0, NULL);
    for (; layer; layer = layer->next) {
        uint32_t fg = layer->color >> 8 | (uint32_t)(255 - (layer->color & 255)) << 24;
        int x0 = layer->dst_x + inset, y0 = layer->dst_y + inset;
        for (int y = MPMAX(inset, y0); y < MPMIN(y0 + layer->h, image->h - inset); y++) {
            const uint8_t *mask = layer->bitmap + (y - y0) * layer->stride;
            uint8_t *row = image->planes[0] + y * image->stride[0];
            for (int x = MPMAX(inset, x0); x < MPMIN(x0 + layer->w, image->w - inset); x++)
                mm_blend(row + x * 4, fg, mask[x - x0]);
        }
    }
}

void mm_rect(struct mp_image *image, int x, int y, int w, int h, uint32_t color)
{
    if (!(color >> 24))
        return;
    for (int j = MPMAX(0, y); j < MPMIN(image->h, y + h); j++) {
        uint8_t *row = image->planes[0] + j * image->stride[0];
        for (int i = MPMAX(0, x); i < MPMIN(image->w, x + w); i++)
            mm_blend(row + i * 4, color, 255);
    }
}

void mm_erase(struct mp_image *image, int x, int y, int w, int h)
{
    int left = MPMAX(0, x), right = MPMIN(image->w, x + w);
    if (left < right)
        for (int j = MPMAX(0, y); j < MPMIN(image->h, y + h); j++)
            memset(image->planes[0] + j * image->stride[0] + left * 4, 0, (right - left) * 4);
}

void mm_layer_free(struct mm_layer *layer)
{
    talloc_free(layer->image);
    *layer = (struct mm_layer){0};
}

bool mm_layer_new(struct mm_layer *layer, int x, int y, int w, int h)
{
    mm_layer_free(layer);
    if (w <= 0 || h <= 0 || w > 1920 + 8 || h > 1080 + 8)
        return false;
    struct mp_image *image = mp_image_alloc(IMGFMT_BGRA, w, h);
    if (!image)
        return false;
    *layer = (struct mm_layer){ image, x, y };
    mm_erase(image, 0, 0, w, h);
    return true;
}

void mm_layer_add(struct mm_layer *dst, const struct mm_layer *src,
                  int left, int top, int right, int bottom, unsigned alpha)
{
    const struct mp_image *input = src->image;
    struct mp_image *output = dst->image;
    int dx = src->x - dst->x, dy = src->y - dst->y;
    left = MPMAX(left, MPMAX(0, -dx));
    right = MPMIN(right, MPMIN(input->w, output->w - dx));
    top = MPMAX(top, MPMAX(0, -dy));
    bottom = MPMIN(bottom, MPMIN(input->h, output->h - dy));
    for (int y = top; y < bottom; y++) {
        const uint8_t *s = input->planes[0] + y * input->stride[0];
        uint8_t *d = output->planes[0] + (y + dy) * output->stride[0];
        for (int x = left; x < right; x++) {
            unsigned a = scale(s[x * 4 + 3], alpha);
            if (!a)
                continue;
            uint8_t *pixel = d + (x + dx) * 4;
            for (int c = 0; c < 4; c++)
                pixel[c] = scale(s[x * 4 + c], alpha) + scale(pixel[c], 255 - a);
        }
    }
}

bool mm_layer_crop(struct mm_layer *layer)
{
    struct mp_image *img = layer->image;
    int left = img->w, right = 0, top = img->h, bottom = 0;
    for (int y = 0; y < img->h; y++) {
        const uint8_t *row = img->planes[0] + y * img->stride[0];
        for (int x = 0; x < img->w; x++) {
            if (row[x * 4 + 3]) {
                left = MPMIN(x, left);
                right = MPMAX(right, x + 1);
                top = MPMIN(y, top);
                bottom = y + 1;
            }
        }
    }
    if (left == img->w) {
        mm_layer_free(layer);
        return false;
    }
    mp_image_crop(img, left, top, right, bottom);
    layer->x += left;
    layer->y += top;
    return true;
}
