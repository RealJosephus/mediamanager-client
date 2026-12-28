// SPDX-License-Identifier: GPL-3.0-or-later
#include "document.h"
#include <math.h>
#include <stdlib.h>
#include <string.h>

// 3GPP TS 26.245. Treat a malformed box as a failure of this sample only.
// Character indices address Unicode scalar values, not UTF-8 bytes.
struct input {
    const uint8_t *p;
    size_t left;
    bool bad;
};

static const uint8_t *take(struct input *s, size_t count)
{
    if (s->bad || count > s->left) {
        s->bad = true;
        return NULL;
    }
    const uint8_t *p = s->p;
    s->p += count;
    s->left -= count;
    return p;
}

static unsigned get(struct input *s, size_t n)
{
    const uint8_t *p = take(s, n);
    unsigned value = 0;
    for (size_t i = 0; p && i < n; i++)
        value = value * 256 + p[i];
    return value;
}

static uint32_t rgba(struct input *s)
{
    uint32_t v = get(s, 4);
    return (v >> 8) | (v << 24);
}

struct rect {
    int left, top, right, bottom;
};

static struct rect region(struct input *s)
{
    struct rect r;
    r.top = (int16_t)get(s, 2);
    r.left = (int16_t)get(s, 2);
    r.bottom = (int16_t)get(s, 2);
    r.right = (int16_t)get(s, 2);
    return r;
}

struct face {
    unsigned id, flags, size;
    uint32_t color;
};

static struct face font(struct input *s)
{
    struct face f;
    f.id = get(s, 2);
    f.flags = get(s, 1);
    f.size = get(s, 1);
    f.color = rgba(s);
    return f;
}

struct point {
    const char *byte;
    struct face *face;
    bool blink, highlight, boundary;
};

struct sample {
    struct mm_document *d;
    struct point *points;
    unsigned chars, flags, styles;
    int64_t duration, delay;
    int timescale;
    struct rect box;
    const char **fonts[256];
    struct mm_doc_karaoke *k;
    bool wrap;
};

static int64_t timecode(struct sample *s, struct input *src)
{
    return llround(1000. * get(src, 4) / s->timescale);
}

static bool boxes(struct sample *s, struct input *src, bool header)
{
    unsigned count = 0;
    while (src->left) {
        if (++count > 4096) return false;
        uint64_t bytes = get(src, 4);
        const uint8_t *name = take(src, 4);
        if (!name) return false;
        if (!bytes) bytes = src->left + 8;
        if (bytes == 1) {
            uint64_t n = get(src, 4);
            n = n * UINT64_C(4294967296) + get(src, 4);
            if (n < 16) return false;
            bytes = n - 8;
        }
        if (bytes < 8 || bytes - 8 > src->left) return false;
        struct input in = { .p = take(src, bytes - 8), .left = bytes - 8 };
        if (src->bad) return false;
        if (header) {
            if (memcmp(name, "ftab", 4))
                continue;
            unsigned n = get(&in, 2);
            for (unsigned i = 0; i < n; i++) {
                unsigned id = get(&in, 2);
                size_t len = get(&in, 1);
                const uint8_t *p = take(&in, len);
                if (!p) return false;
                while (len && !p[len - 1]) len--;
                if (len && mm_doc_utf8(p, len)) {
                    if (!s->fonts[id >> 8])
                        s->fonts[id >> 8] = mm_doc_alloc(s->d, 256 * sizeof(const char *));
                    if (!s->fonts[id >> 8]) return false;
                    s->fonts[id >> 8][id & 255] = mm_doc_string(s->d, (const char *)p, len);
                }
            }
        } else if (!memcmp(name, "hclr", 4)) {
            s->k->has_color = true;
            s->k->color = rgba(&in);
        } else if (!memcmp(name, "tbox", 4)) {
            s->box = region(&in);
        } else if (!memcmp(name, "twrp", 4)) {
            s->wrap = get(&in, 1) == 1;
        } else if (!memcmp(name, "dlay", 4)) {
            s->delay = timecode(s, &in);
        } else if (!memcmp(name, "krok", 4)) {
            if (s->k->count)
                return false;
            int64_t start = timecode(s, &in);
            unsigned n = get(&in, 2);
            if (n > 16384) return false;
            s->k->count = n;
            if (n && !(s->k->phrases = mm_doc_alloc(s->d, n * sizeof(*s->k->phrases))))
                return false;
            for (unsigned i = 0; i < n; i++) {
                int64_t end = timecode(s, &in);
                unsigned a = get(&in, 2), b = get(&in, 2);
                if (s->flags & 0x800) a = 0;
                if (in.bad || end < start || end > s->duration + 1 || a > b || b > s->chars)
                    return false;
                s->k->phrases[i] = (struct mm_doc_highlight){ start, end, a, b };
                s->points[a].boundary = s->points[b].boundary = true;
                start = end;
            }
        } else if (!memcmp(name, "styl", 4) || !memcmp(name, "hlit", 4) || !memcmp(name, "blnk", 4)) {
            bool styl = !memcmp(name, "styl", 4);
            unsigned n = styl ? get(&in, 2) : 1;
            if (styl && (s->styles += n) > 32768) return false;
            for (unsigned i = 0; i < n; i++) {
                unsigned a = get(&in, 2), b = get(&in, 2);
                if (in.bad || a > b || b > s->chars)
                    return false;
                s->points[a].boundary = s->points[b].boundary = true;
                struct face *style = NULL;
                if (styl) {
                    style = mm_doc_alloc(s->d, sizeof(*style));
                    if (!style) return false;
                    *style = font(&in);
                }
                // Static ranges of the same kind may not overlap. Their
                // total work is therefore bounded by the sample length.
                for (unsigned j = a; j < b; j++) {
                    if (style) {
                        if (s->points[j].face) return false;
                        s->points[j].face = style;
                    } else {
                        bool *v = name[0] == 'h' ? &s->points[j].highlight : &s->points[j].blink;
                        if (*v) return false;
                        *v = true;
                    }
                }
            }
        }
        if (in.bad || s->d->failed)
            return false;
        // Unknown boxes, including interactive hyperlinks, are inert.
    }
    return !src->bad;
}

static enum mm_alignment gravity(int8_t n)
{
    return n == 1 ? MM_CENTER : n < 0 ? MM_END : MM_START;
}

static bool decode(struct sample *s, struct input header, struct input packet,
                   struct mm_tx3g_layout layout)
{
    struct mm_document *d = s->d;
    s->k = mm_doc_alloc(d, sizeof(*s->k));
    if (!s->k)
        return false;
    s->flags = get(&header, 4);
    enum mm_alignment x = gravity(get(&header, 1));
    enum mm_alignment y = gravity(get(&header, 1));
    s->k->background = rgba(&header);
    s->box = region(&header);
    take(&header, 4);
    struct face def = font(&header);
    if (!boxes(s, &header, true))
        return false;

    size_t n = get(&packet, 2);
    const uint8_t *bytes = take(&packet, n);
    if (!bytes || !n)
        return false;
    const char *text;
    if (n >= 2 && ((bytes[0] == 254 && bytes[1] == 255) || (bytes[0] == 255 && bytes[1] == 254))) {
        text = mm_doc_utf16(d, bytes + 2, n - 2, bytes[0] == 255);
    } else {
        if (n >= 3 && !memcmp(bytes, "\xef\xbb\xbf", 3)) {
            bytes += 3;
            n -= 3;
        }
        if (!mm_doc_utf8(bytes, n)) return false;
        text = mm_doc_string(d, (const char *)bytes, n);
    }
    if (!text || !*text)
        return false;
    size_t length = strlen(text);
    s->points = mm_doc_alloc(d, (length + 1) * sizeof(*s->points));
    if (!s->points) return false;
    for (size_t i = 0; i < length; i++) {
        if ((text[i] & 0xc0) != 0x80)
            s->points[s->chars++].byte = text + i;
    }
    s->points[s->chars].byte = text + length;
    if (!boxes(s, &packet, false))
        return false;

    int w = layout.width > 0 ? layout.width : d->width;
    int h = layout.height > 0 ? layout.height : d->height;
    if (s->flags & 0x40000 && s->k->background >> 24) {
        struct mm_doc_geometry fill = mm_doc_box(d);
        fill.fill = s->k->background;
        fill.x = layout.left; fill.y = layout.top;
        fill.w = w; fill.h = h;
        fill.positioned = true;
        if (!mm_doc_paragraph(d, fill, 0, s->duration))
            return false;
    }
    struct mm_doc_geometry box = mm_doc_box(d);
    bool vertical = s->flags & 0x20000;
    box.writing = vertical ? MM_VERTICAL_RL : MM_HORIZONTAL;
    box.wrap = s->wrap;
    box.text = vertical ? y : x;
    box.block = vertical ? (x == MM_CENTER ? x : x == MM_START ? MM_END : MM_START) : y;
    bool explicit_box = s->box.right > s->box.left && s->box.bottom > s->box.top;
    box.x = layout.left + (explicit_box ? s->box.left : 0);
    box.y = layout.top + (explicit_box ? s->box.top : 0);
    box.w = explicit_box ? s->box.right - s->box.left : w;
    box.h = explicit_box ? s->box.bottom - s->box.top : h;
    box.positioned = vertical || explicit_box || layout.left || layout.top;
    box.clip = true;
    // A missing text box uses the picture for alignment, not as a solid
    // backdrop. Only the explicit track-fill flag paints the whole region.
    uint32_t background = s->flags & 0x40000 ? 0 : s->k->background;
    box.fill = explicit_box ? background : 0;
    struct mm_doc_block *b = mm_doc_paragraph(d, box, 0, s->duration);
    if (!b) return false;
    b->karaoke = s->k;
    b->scroll = (s->flags & 0x60) ? s->flags : 0;
    b->delay = s->delay;
    for (unsigned i = 0; i < s->chars;) {
        struct point *p = &s->points[i];
        unsigned end = i + 1;
        while (end < s->chars && !s->points[end].boundary)
            end++;
        struct face f = p->face ? *p->face : def;
        struct mm_doc_font face = mm_doc_default(d);
        face.upright = vertical;
        if (s->fonts[f.id >> 8] && s->fonts[f.id >> 8][f.id & 255])
            face.family = s->fonts[f.id >> 8][f.id & 255];
        face.bold = f.flags & 1;
        face.italic = f.flags & 2;
        face.underline = f.flags & 4;
        face.blink = p->blink;
        face.color = f.color;
        if (!explicit_box)
            face.background = background;
        if (f.size || def.size)
            face.size = f.size ? f.size : def.size;
        if (p->highlight) {
            if (s->k->has_color)
                face.background = s->k->color;
            else {
                face.color = ~f.color | 0xff000000u;
                face.background = ~s->k->background | 0xff000000u;
            }
        }
        const char *part = mm_doc_string(d, p->byte, s->points[end].byte - p->byte);
        struct mm_doc_span *span = mm_doc_text(d, b, face, 0, s->duration, part, true);
        if (!span) return false;
        span->offset = i;
        span->karaoke = s->k;
        i = end;
    }
    return true;
}

struct mm_document *mm_tx3g(const uint8_t *header, size_t hlen, const uint8_t *packet,
                            size_t len, struct mm_tx3g_layout layout, int64_t duration)
{
    if (!header || !packet || hlen < 30 || len < 2 || hlen > MM_DOC_MAX || len > MM_DOC_MAX ||
        layout.timescale <= 0 || duration <= 0 || duration > MM_DOC_FOREVER ||
        layout.left < -65536 || layout.left > 65536 || layout.top < -65536 || layout.top > 65536 ||
        layout.width > 65536 || layout.height > 65536)
        return NULL;
    struct mm_document *d = mm_doc_new();
    if (!d) return NULL;
    if (layout.video_width > 0 && layout.video_width <= 65536)
        d->width = layout.video_width;
    if (layout.video_height > 0 && layout.video_height <= 65536)
        d->height = layout.video_height;
    d->cell_x = d->width / 32;
    d->cell_y = d->height / 15;
    struct sample s = { .d = d, .timescale = layout.timescale, .duration = duration };
    if (!decode(&s, (struct input){ .p = header, .left = hlen },
                (struct input){ .p = packet, .left = len }, layout) || !mm_doc_finish(d)) {
        mm_doc_free(d);
        return NULL;
    }
    return d;
}
