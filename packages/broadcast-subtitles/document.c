// SPDX-License-Identifier: GPL-3.0-or-later
#include "document.h"
#include <ctype.h>
#include <limits.h>
#include <stdlib.h>
#include <string.h>

struct mm_doc_pool {
    struct mm_doc_pool *previous;
    size_t available;
    max_align_t data[];
};

struct mm_document *mm_doc_new(void)
{
    struct mm_document *d = calloc(1, sizeof(*d));
    if (d) {
        d->width = 1280;
        d->height = 720;
        d->cell_x = 40;
        d->cell_y = 48;
        d->fps = 30;
        d->tick = d->subframe = 1;
    }
    return d;
}

void mm_doc_free(struct mm_document *d)
{
    if (!d)
        return;
    while (d->pool) {
        struct mm_doc_pool *prev = d->pool->previous;
        free(d->pool);
        d->pool = prev;
    }
    free(d);
}

void *mm_doc_alloc(struct mm_document *d, size_t n)
{
    if (d->failed || n > 64 * 1024 * 1024) {
        d->failed = true;
        return NULL;
    }
    const size_t unit = sizeof(max_align_t);
    n = (n + unit - 1) / unit;
    if (!d->pool || d->pool->available < n) {
        size_t count = n > 1024 ? n : 1024;
        size_t size = sizeof(*d->pool) + count * unit;
        struct mm_doc_pool *p = d->bytes + size <= 64 * 1024 * 1024 ? calloc(1, size) : NULL;
        if (!p) {
            d->failed = true;
            return NULL;
        }
        p->previous = d->pool;
        p->available = count;
        d->pool = p;
        d->bytes += size;
    }
    d->pool->available -= n;
    return &d->pool->data[d->pool->available];
}

const char *mm_doc_string(struct mm_document *d, const char *s, size_t n)
{
    char *result = mm_doc_alloc(d, n + 1);
    if (!result)
        return "";
    if (n)
        memcpy(result, s, n);
    return result;
}

int mm_doc_scalar(uint32_t c, char bytes[4])
{
    if (!c || (c >= 0xd800 && c <= 0xdfff) || c > 0x10ffff)
        return 0;
    int count = c < 0x80 ? 1 : c < 0x800 ? 2 : c < 0x10000 ? 3 : 4;
    for (int i = count - 1; i > 0; i--) {
        bytes[i] = 0x80 | (c & 63);
        c >>= 6;
    }
    bytes[0] = c | (unsigned[]){0, 0, 0xc0, 0xe0, 0xf0}[count];
    return count;
}

bool mm_doc_utf8(const uint8_t *s, size_t n)
{
    for (size_t i = 0; i < n;) {
        uint8_t c = s[i++];
        if (!c)
            return false;
        if (c < 0x80)
            continue;
        int length = c < 0xe0 ? 2 : c < 0xf0 ? 3 : 4;
        if (c < 0xc2 || c > 0xf4 || i + length - 1 > n)
            return false;
        unsigned cp = c & (0x7f >> length);
        for (int j = 1; j < length; j++) {
            if ((s[i] & 0xc0) != 0x80)
                return false;
            cp = (cp << 6) | (s[i++] & 63);
        }
        if (mm_doc_scalar(cp, (char[4]){0}) != length)
            return false;
    }
    return true;
}

const char *mm_doc_utf16(struct mm_document *d, const uint8_t *text, size_t n, bool le)
{
    if (n % 2 || n > MM_DOC_MAX)
        return NULL;
    char *result = mm_doc_alloc(d, n * 2 + 1);
    if (!result)
        return NULL;
    unsigned high = 0;
    size_t p = 0;
    for (size_t i = 0; i < n; i += 2) {
        unsigned c = text[i + le] * 256u + text[i + !le];
        if (high) {
            if (c < 0xdc00 || c > 0xdfff)
                return NULL;
            c = 0x10000 + (high - 0xd800) * 1024 + (c - 0xdc00);
            high = 0;
        } else if (c >= 0xd800 && c <= 0xdbff) {
            high = c;
            continue;
        }
        int count = mm_doc_scalar(c, &result[p]);
        if (!count)
            return NULL;
        p += count;
    }
    return high ? NULL : result;
}

struct mm_doc_geometry mm_doc_box(struct mm_document *d)
{
    return (struct mm_doc_geometry){ .w = d->width, .h = d->height,
        .text = MM_CENTER, .block = MM_END, .wrap = true };
}

struct mm_doc_font mm_doc_default(struct mm_document *d)
{
    return (struct mm_doc_font){ .family = "sans-serif", .color = 0xffffffff,
        .edge_color = 0xff000000, .size = d->cell_y, .stretch = 1, .visible = true };
}

struct mm_doc_block *mm_doc_paragraph(struct mm_document *d, struct mm_doc_geometry box,
                                      int64_t start, int64_t end)
{
    if (d->count >= 131072) {
        d->failed = true;
        return NULL;
    }
    struct mm_doc_block *b = mm_doc_alloc(d, sizeof(*b));
    if (!b)
        return NULL;
    *b = (struct mm_doc_block){ .start = start, .end = end, .box = box, .order = d->count++ };
    if (d->last)
        d->last->next = b;
    else
        d->first = b;
    return d->last = b;
}

struct mm_doc_span *mm_doc_text(struct mm_document *d, struct mm_doc_block *b,
                                struct mm_doc_font font, int64_t start, int64_t end,
                                const char *text, bool preserve)
{
    if (!b || !*text || end <= start)
        return NULL;
    size_t length = strlen(text);
    if (length > 65536 || b->chars + length > 65536 || ++d->runs > 262144) {
        d->failed = true;
        return NULL;
    }
    struct mm_doc_span *span = mm_doc_alloc(d, sizeof(*span));
    char *out = mm_doc_alloc(d, length + 1);
    if (!out || !span)
        return NULL;
    size_t p = 0;
    char previous = b->last ? b->last->text[strlen(b->last->text) - 1] : '\n';
    for (const char *s = text; *s; s++) {
        char c = *s;
        if (c == '\r') {
            if (s[1] == '\n')
                continue;
            c = '\n';
        }
        if (!preserve && isspace((unsigned char)c)) {
            if (previous == ' ' || previous == '\n')
                continue;
            c = ' ';
        }
        out[p++] = previous = c;
        if (!isspace((unsigned char)c) && !((unsigned char)c == 0xc2 && (unsigned char)s[1] == 0xa0)
            && !((unsigned char)c == 0xa0 && s > text && (unsigned char)s[-1] == 0xc2))
            b->visible = true;
    }
    if (!p)
        return NULL;
    b->chars += p;
    *span = (struct mm_doc_span){ .text = out, .font = font, .start = start, .end = end };
    if (b->last)
        b->last->next = span;
    else
        b->first = span;
    return b->last = span;
}

static int compare_start(const void *p, const void *q)
{
    const struct mm_doc_block *a = *(struct mm_doc_block *const *)p;
    const struct mm_doc_block *b = *(struct mm_doc_block *const *)q;
    return a->start != b->start ? (a->start < b->start ? -1 : 1) : (int)a->order - (int)b->order;
}

// A balanced interval tree also handles a long-lived region behind a very
// large number of short, non-overlapping dialogue paragraphs.
static int64_t index_intervals(struct mm_doc_block **v, unsigned lo, unsigned hi)
{
    if (lo == hi)
        return 0;
    unsigned mid = lo + (hi - lo) / 2;
    int64_t left = index_intervals(v, lo, mid);
    int64_t right = index_intervals(v, mid + 1, hi);
    int64_t end = left > right ? left : right;
    return v[mid]->through = end > v[mid]->end ? end : v[mid]->end;
}

bool mm_doc_finish(struct mm_document *d)
{
    if (!d || d->failed || !d->count)
        return false;
    d->sorted = mm_doc_alloc(d, sizeof(*d->sorted) * d->count);
    if (!d->sorted)
        return false;
    unsigned count = 0;
    for (struct mm_doc_block *b = d->first; b; b = b->next) {
        if (b->start < b->end && (b->visible || b->image || b->box.fill))
            d->sorted[count++] = b;
    }
    d->count = count;
    if (!count)
        return false;
    if (!d->tracks)
        d->tracks = 1;
    qsort(d->sorted, count, sizeof(*d->sorted), compare_start);
    d->duration = index_intervals(d->sorted, 0, count);
    return true;
}

static const struct mm_doc_highlight *phrase(const struct mm_doc_karaoke *k, int64_t at)
{
    unsigned lo = 0, hi = k->count;
    while (lo < hi) {
        unsigned mid = lo + (hi - lo) / 2;
        if (k->phrases[mid].end <= at) lo = mid + 1;
        else hi = mid;
    }
    return lo < k->count ? &k->phrases[lo] : NULL;
}

struct mm_doc_font mm_doc_font_at(const struct mm_doc_span *span, int64_t at)
{
    struct mm_doc_font font = span->font;
    unsigned applied = 0;
    for (struct mm_doc_animation *a = span->animation; a; a = a->previous) {
        if (at < a->start || at >= a->end)
            continue;
        unsigned mask = a->mask & ~applied;
        if (mask & MM_ANIM_COLOR) font.color = a->font.color;
        if (mask & MM_ANIM_BACKGROUND) font.background = a->font.background;
        if (mask & MM_ANIM_VISIBLE) font.visible = a->font.visible;
        if (mask & MM_ANIM_BOLD) font.bold = a->font.bold;
        if (mask & MM_ANIM_ITALIC) font.italic = a->font.italic;
        if (mask & MM_ANIM_SIZE) font.size = a->font.size;
        if (mask & MM_ANIM_UNDERLINE) font.underline = a->font.underline;
        applied |= mask;
    }
    if (span->karaoke) {
        const struct mm_doc_karaoke *k = span->karaoke;
        const struct mm_doc_highlight *h = phrase(k, at);
        if (h && at >= h->start && span->offset >= h->from && span->offset < h->to) {
            if (k->has_color) font.color = k->color;
            else {
                font.color = ~span->font.color | 0xff000000u;
                font.background = ~k->background | 0xff000000u;
            }
        }
    }
    if (font.blink && (at - span->start) / 500 % 2)
        font.visible = false;
    return font;
}

static void boundary(struct mm_doc_frame *f, int64_t at, int64_t t)
{
    if (t <= at && t > f->start) f->start = t;
    if (t > at && t < f->end) f->end = t;
}

static void visible(struct mm_doc_block **v, unsigned lo, unsigned hi, unsigned channel,
                    int64_t at, struct mm_doc_frame *f)
{
    if (lo == hi || f->count == MM_DOC_LAYERS)
        return;
    unsigned mid = lo + (hi - lo) / 2;
    const struct mm_doc_block *b = v[mid];
    if (b->through <= at) {
        boundary(f, at, b->through);
        return;
    }
    if (v[lo]->start > at) {
        boundary(f, at, v[lo]->start);
        return;
    }
    visible(v, lo, mid, channel, at, f);
    if ((!b->channel || channel == b->channel) && f->count < MM_DOC_LAYERS) {
        boundary(f, at, b->start);
        boundary(f, at, b->end);
        if (at >= b->start && at < b->end) {
            for (const struct mm_doc_span *s = b->first; s; s = s->next) {
                boundary(f, at, s->start);
                boundary(f, at, s->end);
                for (struct mm_doc_animation *a = s->animation; a; a = a->previous) {
                    boundary(f, at, a->start);
                    boundary(f, at, a->end);
                }
                if (at >= s->start && at < s->end && s->font.blink)
                    f->animate = true;
            }
            f->animate |= b->scroll != 0;
            if (b->karaoke && b->karaoke->count) {
                const struct mm_doc_highlight *h = phrase(b->karaoke, at);
                if (h) {
                    boundary(f, at, h->start);
                    boundary(f, at, h->end);
                } else {
                    boundary(f, at, b->karaoke->phrases[b->karaoke->count - 1].end);
                }
            }
            f->positioned |= b->box.positioned;
            f->blocks[f->count++] = b;
        }
    }
    visible(v, mid + 1, hi, channel, at, f);
}

static int paint_order(const void *p, const void *q)
{
    const struct mm_doc_block *a = *(const struct mm_doc_block *const *)p;
    const struct mm_doc_block *b = *(const struct mm_doc_block *const *)q;
    if (a->box.z != b->box.z)
        return a->box.z < b->box.z ? -1 : 1;
    if (a->speaker != b->speaker)
        return a->speaker ? -1 : 1;
    return (int)a->order - (int)b->order;
}

void mm_doc_present(const struct mm_document *d, unsigned channel,
                    int64_t at, struct mm_doc_frame *f)
{
    *f = (struct mm_doc_frame){ .end = MM_DOC_FOREVER };
    if (at < 0) {
        f->end = 0;
        return;
    }
    visible(d->sorted, 0, d->count, channel, at, f);
    bool dialogue = false;
    for (unsigned i = 0; i < f->count; i++)
        dialogue |= !f->blocks[i]->speaker;
    if (!dialogue)
        f->count = 0;
    if (f->count > 1)
        qsort(f->blocks, f->count, sizeof(f->blocks[0]), paint_order);
}

bool mm_doc_color(const char *text, uint32_t *color)
{
    static const struct { const char *name; uint32_t value; } colors[] = {
        { "black", 0 }, { "white", 0xffffff }, { "red", 0xff0000 }, { "lime", 0x00ff00 },
        { "blue", 0x0000ff }, { "yellow", 0xffff00 }, { "aqua", 0x00ffff }, { "cyan", 0x00ffff },
        { "magenta", 0xff00ff }, { "fuchsia", 0xff00ff }, { "green", 0x008000 }, { "teal", 0x008080 },
        { "navy", 0x000080 }, { "olive", 0x808000 }, { "purple", 0x800080 }, { "maroon", 0x800000 },
        { "gray", 0x808080 }, { "grey", 0x808080 }, { "silver", 0xc0c0c0 }, { "orange", 0xffa500 }
    };
    char lower[64];
    size_t n = 0;
    while (*text) {
        unsigned char c = *text++;
        if (isspace(c))
            continue;
        if (n >= sizeof(lower) - 1)
            return false;
        lower[n++] = tolower(c);
    }
    lower[n] = 0;
    if (!strcmp(lower, "transparent")) {
        *color = 0;
        return true;
    }
    for (unsigned i = 0; i < sizeof(colors) / sizeof(colors[0]); i++) {
        if (!strcmp(lower, colors[i].name)) {
            *color = 0xff000000u | colors[i].value;
            return true;
        }
    }
    if (n >= 5 && (!strncmp(lower, "rgb(", 4) || !strncmp(lower, "rgba(", 5))) {
        int count = lower[3] == 'a' ? 4 : 3;
        char *p = lower + count + 1;
        unsigned c[] = {0, 0, 0, 255};
        for (int i = 0; i < count; i++) {
            if (!isdigit((unsigned char)*p))
                return false;
            char *end;
            unsigned long v = strtoul(p, &end, 10);
            if (v > 255 || *end != (i == count - 1 ? ')' : ','))
                return false;
            c[i] = v;
            p = end + 1;
        }
        if (*p)
            return false;
        *color = (c[3] << 24) | (c[0] << 16) | (c[1] << 8) | c[2];
        return true;
    }
    const char *p = lower;
    if (*p == '#') {
        p++;
        n--;
    }
    if (n != 3 && n != 4 && n != 6 && n != 8)
        return false;
    uint32_t value = 0;
    for (; *p; p++) {
        const char *digits = "0123456789abcdef";
        const char *hex = strchr(digits, *p);
        if (!hex)
            return false;
        unsigned c = hex - digits;
        value = n <= 4 ? value * 256 + c * 17 : value * 16 + c;
    }
    *color = n == 4 || n == 8 ? (value >> 8) | (value << 24) : 0xff000000u | value;
    return true;
}
