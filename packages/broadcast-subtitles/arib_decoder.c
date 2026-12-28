// SPDX-License-Identifier: GPL-3.0-or-later
#include "arib_decoder.h"
#include "arib_bitmap.h"
#include "arib_charset.h"
#include "arib_tables.h"

#include <math.h>
#include <stdlib.h>
#include <string.h>

enum { GLYPHS = 65536 + 15 * 94, MAX_UPDATES = 64 };

struct pen {
    struct b24_charset alphabet;
    bool mobile, latin, ucs, rollup, vertical, positioned;
    int width, height, area_w, area_h, left, top, font_w, font_h;
    int hspace, vspace, x, y, sx, sy;
    int palette, fg, bg, edge, flash, highlight;
    bool underline, bold, italic;
};

struct mm_b24_decoder {
    int service;
    bool mobile, alternate;
    struct pen pen;
    uint8_t *setup;
    size_t size, retained;
    struct b24_object **table;
};

// Stage a whole group. A short control, damaged image or truncated DRCS
// must not leave the visible page or the designation registers half changed.
struct batch {
    struct mm_b24_decoder *owner;
    struct b24_object **table;
    struct pen pen;
    bool changed;
    int repeat, allowance, count, updates, copies;
    struct b24_mark marks[B24_MARKS];
    double time, deadlines[MAX_UPDATES];
    struct b24_page *pages[MAX_UPDATES];
};

static int maximum(int a, int b) { return a > b ? a : b; }

static void writing(struct pen *p, int format)
{
    p->width = 960;
    p->height = 540;
    if (p->mobile) {
        p->width = 320;
        p->height = 180;
    } else if (format == 5 || format == 6) {
        p->width = 1920;
        p->height = 1080;
    } else if (format == 9 || format == 10) {
        p->width = 720;
        p->height = 480;
    } else if (format == 11 || format == 12) {
        p->width = 1280;
        p->height = 720;
    }
    p->area_w = p->width;
    p->area_h = p->height;
    p->left = p->top = 0;
    p->positioned = false;
    p->font_w = p->font_h = p->mobile ? 18 : 36;
    p->hspace = p->mobile || p->latin ? 2 : format == 8 ? 12 : format == 10 ? 8 : 4;
    p->vspace = p->mobile ? 6 : p->latin || format == 9 ? 16 : 24;
    p->vertical = !p->mobile && (format == 6 || format == 8 || format == 10 || format == 12);
}

static struct b24_object *retain(struct b24_object *o)
{
    if (o)
        o->references++;
    return o;
}

static void release(struct b24_object *o)
{
    if (o && !--o->references) {
        o->owner->retained -= o->bytes;
        free(o);
    }
}

static struct b24_object *object(struct batch *b, int w, int h, int depth, size_t bytes)
{
    struct mm_b24_decoder *d = b->owner;
    if (sizeof(struct b24_object) + bytes > B24_BYTES - d->retained)
        return NULL;
    struct b24_object *o = malloc(sizeof(*o) + bytes);
    if (o) {
        *o = (struct b24_object){ .owner = d, .references = 1, .bytes = sizeof(*o) + bytes,
                                  .width = w, .height = h, .depth = depth };
        d->retained += o->bytes;
    }
    return o;
}

static void free_table(struct b24_object **table)
{
    if (table) {
        for (int i = 0; i < GLYPHS; i++)
            release(table[i]);
        free(table);
    }
}

void mm_b24_page_free(struct b24_page *page)
{
    if (page) {
        for (int i = 0; i < page->count; i++)
            release(page->marks[i].object);
        free(page);
    }
}

static void clear(struct batch *b)
{
    for (int i = 0; i < b->count; i++)
        release(b->marks[i].object);
    b->count = 0;
    b->changed = true;
}

static bool snapshot(struct batch *b)
{
    if (!b->changed)
        return true;
    if (b->updates == MAX_UPDATES || b->copies + b->count > B24_MARKS * 8)
        return false;
    struct b24_page *page = NULL;
    if (b->count) {
        size_t pixels = 0;
        for (int i = 0; i < b->count; i++) {
            const struct b24_mark *m = &b->marks[i];
            pixels += (size_t)m->w * m->h;
            if (pixels > B24_BYTES)
                return false;
        }
        page = malloc(sizeof(*page) + b->count * sizeof(*page->marks));
        if (!page)
            return false;
        *page = (struct b24_page){ .count = b->count, .width = b->pen.width,
            .height = b->pen.height, .vertical = b->pen.vertical, .anchored = b->pen.vertical };
        for (int i = 0; i < b->count; i++) {
            struct b24_mark m = b->marks[i];
            retain(m.object);
            page->marks[i] = m;
            page->anchored |= m.object && !m.object->depth;
            page->flashing |= m.flash != 0;
        }
    }
    b->copies += b->count;
    b->deadlines[b->updates] = b->time;
    b->pages[b->updates++] = page;
    b->changed = false;
    return true;
}

static bool glyphs(struct batch *b, const uint8_t *p, size_t n, bool one)
{
    if (!n)
        return false;
    if (!b->table) {
        b->table = calloc(GLYPHS, sizeof(*b->table));
        if (!b->table)
            return false;
        if (b->owner->table)
            for (int i = 0; i < GLYPHS; i++)
                b->table[i] = retain(b->owner->table[i]);
    }
    size_t pos = 1;
    for (int i = 0; i < p[0]; i++) {
        if (n - pos < 3)
            return false;
        unsigned a = p[pos], c = p[pos + 1], count = p[pos + 2], slot = a * 256 + c;
        pos += 3;
        if (one) {
            c &= 127;
            if (a < 0x41 || a > 0x4f || c < 0x21 || c > 0x7e)
                return false;
            slot = 65536 + (a - 0x41) * 94 + c - 0x21;
        } else if (!b->pen.ucs) {
            slot &= 0x7f7f;
        }
        if (!count)
            return false;
        for (unsigned j = 0; j < count; j++) {
            if (n - pos < 4 || (p[pos] & 15) > 1)
                return false;
            int levels = p[pos + 1] + 2, w = p[pos + 2], h = p[pos + 3];
            int depth = levels == 2 ? 1 : levels == 4 ? 2 : levels == 8 ? 3 : 0;
            pos += 4;
            int bits = w * h * depth;
            if (!bits || bits % 8 || (size_t)bits / 8 > n - pos)
                return false;
            if (!j && !(one && b->pen.ucs)) {
                struct b24_object *o = object(b, w, h, depth, bits / 8);
                if (!o)
                    return false;
                memcpy(o->data, p + pos, bits / 8);
                release(b->table[slot]);
                b->table[slot] = o;
            }
            pos += bits / 8;
        }
    }
    return pos == n;
}

static bool bitmap(struct batch *b, const uint8_t *p, size_t n)
{
    struct b24_bitmap image;
    if (b->count == B24_MARKS ||
        !mm_b24_bitmap(&image, p, n, B24_BYTES - b->owner->retained))
        return false;
    int area = image.width * image.height;
    struct b24_object *o = object(b, image.width, image.height, 0, area + 128);
    if (o) {
        int flash = 0;
        for (int i = 0; i < 128; i++) {
            o->data[i] = image.flash[i];
            flash |= image.flash[i];
        }
        memcpy(o->data + 128, image.pixels, area);
        b->marks[b->count++] = (struct b24_mark){
            .x = image.x, .y = image.y, .w = image.width, .h = image.height,
            .object = o, .flash = flash,
        };
        b->changed = true;
    }
    free(image.pixels);
    return o != NULL;
}

static int dx(const struct pen *p) { return maximum(1, (p->font_w + p->hspace) * p->sx / 4); }
static int dy(const struct pen *p) { return maximum(1, (p->font_h + p->vspace) * p->sy / 4); }

static void position(struct pen *p, int row, int col)
{
    p->x = p->left + (p->vertical ? p->area_w - dx(p) * (row + 1) : dx(p) * col);
    p->y = p->top + dy(p) * ((p->vertical ? col : row) + 1) - 1;
    p->positioned = true;
}

static void scroll(struct batch *b)
{
    struct pen *p = &b->pen;
    int kept = 0;
    for (int i = 0; i < b->count; i++) {
        struct b24_mark m = b->marks[i];
        if ((!m.object || m.object->depth) && m.x >= p->left && m.x < p->left + p->area_w &&
            m.y + m.h > p->top && m.y + m.h <= p->top + p->area_h) {
            if (p->vertical)
                m.x += dx(p);
            else
                m.y -= dy(p);
            if (m.x >= p->left + p->area_w || m.y + m.h <= p->top) {
                release(m.object);
                continue;
            }
        }
        b->marks[kept++] = m;
    }
    b->count = kept;
    b->changed = true;
}

static int div_floor(int value, int unit)
{
    return value / unit - (value % unit < 0);
}

static void advance(struct batch *b, int columns, int lines, bool newline)
{
    struct pen *p = &b->pen;
    if (!p->positioned)
        position(p, 0, 0);
    int w = dx(p), h = dy(p);
    int cols = maximum(1, p->vertical ? p->area_h / h : p->area_w / w);
    int rows = maximum(1, p->vertical ? p->area_w / w : p->area_h / h);
    int across = div_floor(p->x - p->left, w);
    int down = div_floor(p->y + 1 - p->top, h) - 1;
    int col = newline ? 0 : (p->vertical ? down : across) + columns;
    int row = p->vertical ? div_floor(p->left + p->area_w - p->x, w) - 1 : down;
    row += lines + div_floor(col, cols);
    if (row >= rows && p->rollup) {
        scroll(b);
        row = rows - 1;
    }
    position(p, (row % rows + rows) % rows, (col % cols + cols) % cols);
}

static bool put(struct batch *b, struct b24_mark m)
{
    if (!m.combine) {
        int kept = 0;
        for (int i = 0; i < b->count; i++) {
            struct b24_mark prior = b->marks[i];
            if ((!prior.object || prior.object->depth) && !prior.combine &&
                prior.x >= m.x && prior.y >= m.y && prior.x + prior.w <= m.x + m.w &&
                prior.y + prior.h <= m.y + m.h) {
                release(prior.object);
                continue;
            }
            b->marks[kept++] = prior;
        }
        b->count = kept;
    }
    if (b->count >= B24_MARKS || b->allowance-- <= 0)
        return false;
    retain(m.object);
    b->marks[b->count++] = m;
    b->changed = true;
    return true;
}

static bool print_letter(struct batch *b, struct b24_letter ch)
{
    if (!ch.code && !ch.drcs)
        return true;
    struct pen *p = &b->pen;
    if (!p->positioned)
        position(p, 0, 0);
    int count = ch.nonspacing ? 1 : b->repeat;
    if (!count) {
        count = maximum(1, p->vertical ? (p->top + p->area_h - p->y - 1 + dy(p)) / dy(p)
                                         : (p->left + p->area_w - p->x) / dx(p));
    }
    if (!ch.nonspacing)
        b->repeat = 1;
    struct b24_object **table = b->table ? b->table : b->owner->table;
    struct b24_object *glyph = table && ch.drcs && ch.drcs < GLYPHS ? table[ch.drcs] : NULL;
    for (int i = 0; i < count; i++) {
        struct b24_mark m = {
            .x = p->x, .y = p->y - dy(p) + 1, .w = dx(p), .h = dy(p),
            .font_w = maximum(1, p->font_w * p->sx / 4),
            .font_h = maximum(1, p->font_h * p->sy / 4),
            .code = ch.code, .fg = b24_colors[p->fg], .bg = b24_colors[p->bg],
            .edge = p->edge < 0 ? 0 : b24_colors[p->edge],
            .flash = p->flash, .highlight = p->highlight, .underline = p->underline,
            .italic = p->italic, .bold = p->bold, .combine = ch.nonspacing, .object = glyph,
        };
        if (!put(b, m))
            return false;
        if (ch.combining) {
            m.code = ch.combining;
            m.combine = true;
            m.object = NULL;
            if (!put(b, m))
                return false;
        }
        if (!ch.nonspacing)
            advance(b, 1, 0, false);
    }
    return true;
}

static size_t control_sequence(struct pen *p, const uint8_t *s, size_t n)
{
    int params[8] = {0}, last = 0;
    size_t i = 0;
    for (; i < n && i < 80 && s[i] != 0x20; i++) {
        if (s[i] == ';') {
            if (++last == 8)
                return 0;
        } else if (s[i] >= '0' && s[i] <= '9') {
            params[last] = params[last] * 10 + (s[i] - '0');
            if (params[last] > 65535)
                return 0;
        } else {
            return 0;
        }
    }
    if (i + 1 >= n || s[i] != 0x20)
        return 0;
    int a = params[0], c = params[1];
    switch (s[i + 1]) {
    case 0x53: writing(p, a); break;
    case 0x56:
        if (!a || !c || a > 4096 || c > 4096)
            return 0;
        p->area_w = a; p->area_h = c; break;
    case 0x57:
        if (!a || !c || a > 256 || c > 256)
            return 0;
        p->font_w = a; p->font_h = c; break;
    case 0x58: if (a > 512) return 0; p->hspace = a; break;
    case 0x59: if (a > 512) return 0; p->vspace = a; break;
    case 0x5f: p->left = a; p->top = c; break;
    case 0x61: p->x = a; p->y = c; p->positioned = true; break;
    case 0x63:
        if (c / 100 >= 16 || c % 100 >= 8)
            return 0;
        p->edge = a == 1 || a == 2 ? c % 100 * 16 + c / 100 : -1;
        break;
    case 0x64: p->bold = a & 1; p->italic = a & 2; break;
    }
    return i + 2;
}

static bool statement(struct batch *b, const uint8_t *s, size_t n)
{
    struct pen *p = &b->pen;
    for (size_t i = 0; i < n;) {
        uint32_t c = s[i];
        struct b24_letter ch = {0};
        size_t used = 1;
        if (p->ucs) {
            used = mm_b24_utf8(s + i, n - i, &c);
            if (!used)
                return false;
            if ((c >= 0x20 && c < 0x7f) || c >= 0xa0) {
                ch.code = c;
                if (c >= 0xe000 && c <= 0xf8ff)
                    ch.drcs = c;
                ch.nonspacing = (c >= 0x300 && c < 0x370) || c == 0x3099 || c == 0x309a;
            }
        } else if (c == 0x20 || c == 0xa0) {
            ch.code = 0x20;
        } else if ((c > 0x20 && c < 0x7f) || (c > 0xa0 && c < 0xff)) {
            used = mm_b24_letter(&p->alphabet, s + i, n - i, p->latin, &ch);
            if (!used)
                return false;
            if (!ch.code && !ch.drcs) {
                i += used;
                continue;
            }
        }
        i += used;
        if (ch.code || ch.drcs) {
            if (!print_letter(b, ch))
                return false;
            continue;
        }
        if (c >= 0x80 && c <= 0x87) {
            p->fg = p->palette * 16 + (c & 7);
            continue;
        }
        if ((c == 0x16 || c == 0x8b || (c >= 0x90 && c <= 0x95) ||
             c == 0x97 || c == 0x98) && i == n)
            return false;
        switch (c) {
        case 0x08: advance(b, -1, 0, false); break;
        case 0x09: advance(b, 1, 0, false); break;
        case 0x0a: advance(b, 0, 1, false); break;
        case 0x0b: advance(b, 0, -1, false); break;
        case 0x0c: clear(b); break;
        case 0x0d: advance(b, 0, 1, true); break;
        case 0x0e: p->alphabet.gl = 1; break;
        case 0x0f: p->alphabet.gl = 0; break;
        case 0x16: advance(b, s[i++] & 63, 0, false); break;
        case 0x19: p->alphabet.shift = 2; break;
        case 0x1b:
            used = mm_b24_escape(&p->alphabet, s + i, n - i);
            if (!used)
                return false;
            i += used;
            break;
        case 0x1c:
            if (n - i < 2)
                return false;
            position(p, s[i] & 63, s[i + 1] & 63);
            i += 2;
            break;
        case 0x1d: p->alphabet.shift = 3; break;
        case 0x7f:
            if (!print_letter(b, (struct b24_letter){ .code = 0x2588 }))
                return false;
            break;
        case 0x88: p->sx = p->sy = 2; break;
        case 0x89: p->sx = 2; p->sy = 4; break;
        case 0x8a: p->sx = p->sy = 4; break;
        case 0x8b: {
            unsigned size = s[i++];
            p->sx = size == 0x60 ? 1 : size == 0x44 || size == 0x45 ? 8 : 4;
            p->sy = size == 0x60 ? 1 : size == 0x41 || size == 0x45 ? 8 : 4;
            break;
        }
        case 0x90: {
            uint8_t attr = s[i++];
            if (attr == 0x20) {
                if (i == n)
                    return false;
                p->palette = s[i++] & 7;
            } else if ((attr & 0xf0) == 0x40) {
                p->fg = p->palette * 16 + (attr & 15);
            } else if ((attr & 0xf0) == 0x50) {
                p->bg = p->palette * 16 + (attr & 15);
            }
            break;
        }
        case 0x91:
            p->flash = s[i] == 0x40 ? 1 : s[i] == 0x47 ? -1 : 0;
            i++;
            break;
        case 0x92:
            if (s[i++] == 0x20 && i++ == n)
                return false;
            break;
        case 0x93: case 0x94: i++; break;
        case 0x95:
            // Skip a transmitted macro definition up to its terminating MC.
            while (n - i >= 2 && !(s[i] == 0x95 && s[i + 1] == 0x4f))
                i++;
            if (n - i < 2)
                return false;
            i += 2;
            break;
        case 0x97: p->highlight = s[i++] & 15; break;
        case 0x98: b->repeat = s[i++] & 63; break;
        case 0x99: case 0x9a: p->underline = c == 0x9a; break;
        case 0x9b:
            used = control_sequence(p, s + i, n - i);
            if (!used)
                return false;
            i += used;
            break;
        case 0x9d:
            if (n - i < 2)
                return false;
            if (s[i] == 0x20) {
                if (!snapshot(b))
                    return false;
                b->time += (s[i + 1] & 63) / 10.0;
            } else if (s[i] != 0x28) {
                return false;
            }
            i += 2;
            break;
        }
    }
    return true;
}

static bool units(struct batch *b, const struct mm_b24_group *group)
{
    for (size_t i = 0; i < group->bytes;) {
        const uint8_t *p = group->units + i;
        size_t n = mm_b24_u24(p + 2);
        switch (p[1]) {
        case 0x20:
            if (group->service && !statement(b, p + 5, n))
                return false;
            break;
        case 0x30: case 0x31:
            if (!glyphs(b, p + 5, n, p[1] == 0x30))
                return false;
            break;
        case 0x35:
            if (group->service && !bitmap(b, p + 5, n))
                return false;
            break;
        }
        i += 5 + n;
    }
    return snapshot(b);
}

struct mm_b24_decoder *mm_b24_new(int service, bool mobile)
{
    if (service < 1 || service > MM_B24_LANGS)
        return NULL;
    struct mm_b24_decoder *d = calloc(1, sizeof(*d));
    if (d) {
        d->service = service;
        d->mobile = mobile;
    }
    return d;
}

void mm_b24_decoder_reset(struct mm_b24_decoder *d)
{
    if (!d)
        return;
    free_table(d->table);
    free(d->setup);
    d->setup = NULL;
    d->size = 0;
    d->table = NULL;
    d->pen = (struct pen){0};
}

void mm_b24_free(struct mm_b24_decoder *d)
{
    mm_b24_decoder_reset(d);
    free(d);
}

bool mm_b24_decode(struct mm_b24_decoder *d, const uint8_t *input, size_t size,
                   double pts, const struct b24_page *previous, mm_b24_display display, void *opaque)
{
    struct mm_b24_group g;
    if (!d || !display || !isfinite(pts) || !mm_b24_parse(&g, input, size))
        return false;
    struct mm_b24_language *language = &g.languages[d->service - 1];
    if (g.service) {
        if (g.service != d->service || !d->setup || g.alternate != d->alternate)
            return false;
    } else {
        if (size == d->size && !memcmp(d->setup, input, size))
            return true;
        if (!language->name[0] || language->encoding > 1)
            return false;
    }
    struct batch *b = calloc(1, sizeof(*b));
    if (!b)
        return false;
    b->owner = d;
    b->time = pts;
    b->repeat = 1;
    b->allowance = 8192;
    uint8_t *setup = NULL;
    bool ok = false;
    if (!g.service) {
        setup = malloc(size);
        b->table = calloc(GLYPHS, sizeof(*b->table));
        if (!setup || !b->table)
            goto done;
        memcpy(setup, input, size);
        bool latin = !language->encoding &&
                     (!strcmp(language->name, "por") || !strcmp(language->name, "spa"));
        b->pen = (struct pen){
            .mobile = d->mobile, .ucs = language->encoding == 1, .latin = latin,
            .sx = latin ? 2 : 4, .sy = 4, .fg = 7, .bg = 8, .edge = -1,
            .rollup = language->rollup == 1,
        };
        mm_b24_alphabet(&b->pen.alphabet, d->mobile, latin);
        writing(&b->pen, language->format - 1);
        b->changed = true;
    } else {
        b->pen = d->pen;
        if (previous) {
            b->count = previous->count;
            for (int i = 0; i < previous->count; i++) {
                b->marks[i] = previous->marks[i];
                retain(b->marks[i].object);
            }
        }
    }
    if (!units(b, &g))
        goto done;
    if (setup) {
        free(d->setup);
        d->setup = setup;
        setup = NULL;
        d->size = size;
        d->alternate = g.alternate;
    }
    if (b->table) {
        free_table(d->table);
        d->table = b->table;
        b->table = NULL;
    }
    d->pen = b->pen;
    for (int i = 0; i < b->updates; i++)
        display(opaque, b->deadlines[i], b->pages[i]);
    ok = true;
done:
    if (!ok)
        for (int i = 0; i < b->updates; i++)
            mm_b24_page_free(b->pages[i]);
    clear(b);
    free_table(b->table);
    free(setup);
    free(b);
    return ok;
}
