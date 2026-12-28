// SPDX-License-Identifier: GPL-3.0-or-later
#include "document.h"
#include <ctype.h>
#include <math.h>
#include <stdlib.h>
#include <string.h>
#include <libxml/hash.h>
#include <libxml/parser.h>
#include <libxml/tree.h>

// TTML is consumed as data. Do not install loaders, resolve external
// resources, expand a DTD, execute XInclude or expose the XML tree to mpv.
#define S(x) ((const char *)(x))
#define EQ(a, b) (!strcmp((a), (b)))
#define XML_EQ(a, b) ((a) && xmlStrEqual((a), BAD_CAST (b)))

struct ttml {
    struct mm_document *d;
    xmlHashTablePtr ids, png;
    unsigned budget;
    bool drop;
};

struct computed {
    struct mm_doc_font font;
    struct mm_doc_geometry box;
    struct mm_doc_animation *animations;
    const char *region;
    float opacity;
    int64_t start, end;
    int ruby, position;
    bool hidden;
};

static const char *value(xmlAttrPtr attr)
{
    return attr && attr->children && attr->children->content ? S(attr->children->content) : "";
}

static const char *attr(xmlNodePtr node, const char *name)
{
    for (xmlAttrPtr a = node->properties; a; a = a->next)
        if (XML_EQ(a->name, name))
            return value(a);
    return "";
}

static bool foreign(xmlNodePtr node)
{
    const xmlChar *uri = node->ns ? node->ns->href : NULL;
    return !XML_EQ(uri, "http://www.w3.org/ns/ttml") &&
           !XML_EQ(uri, "http://www.w3.org/2006/10/ttaf1") &&
           !XML_EQ(uri, "http://www.w3.org/2006/04/ttaf1") &&
           !XML_EQ(uri, "http://www.w3.org/2004/11/ttaf1");
}

static bool smpte(xmlNodePtr node)
{
    const xmlChar *uri = node->ns ? node->ns->href : NULL;
    return XML_EQ(uri, "http://www.smpte-ra.org/schemas/2052-1/2010/smpte-tt") ||
           XML_EQ(uri, "http://www.smpte-ra.org/schemas/2052-1/2013/smpte-tt");
}

static void identify(struct ttml *t, xmlNodePtr n, int depth)
{
    if (depth > 64 || !t->budget) {
        t->d->failed = true;
        return;
    }
    for (; n && !t->d->failed; n = n->next) {
        if (n->type != XML_ELEMENT_NODE)
            continue;
        if (!t->budget) {
            t->d->failed = true;
            return;
        }
        t->budget--;
        const char *id = attr(n, "id");
        if (*id && (strlen(id) > 256 || xmlHashAddEntry(t->ids, BAD_CAST id, n)))
            t->d->failed = true;
        if (n->children)
            identify(t, n->children, depth + 1);
    }
}

static const char *space(const char *v)
{
    while (isspace((unsigned char)*v))
        v++;
    return v;
}

static double number(const char **at)
{
    const char *v = space(*at);
    bool negative = *v == '-';
    if (negative || *v == '+')
        v++;
    double result = 0, scale = 1;
    int digits = 0;
    while (isdigit((unsigned char)*v)) {
        result = result * 10 + *v++ - '0';
        if (++digits > 14)
            return NAN;
    }
    if (*v == '.') {
        v++;
        while (isdigit((unsigned char)*v)) {
            scale *= 0.1;
            result += scale * (*v++ - '0');
            digits++;
        }
    }
    if (!digits)
        return NAN;
    *at = v;
    return negative ? -result : result;
}

static double scalar(const char *v)
{
    double n = number(&v);
    return *space(v) ? NAN : n;
}

static int64_t clock_time(struct ttml *t, const char *v)
{
    struct mm_document *d = t->d;
    double a = number(&v), ms = NAN;
    if (!isfinite(a) || a < 0) return -1;
    if (*v == ':') {
        v++;
        double m = number(&v);
        if (!isfinite(m) || m < 0 || m >= 60 || *v != ':')
            return -1;
        v++;
        double s = number(&v);
        if (!(s >= 0 && s < 61))
            return -1;
        ms = ((a * 60 + m) * 60 + s) * 1000;
        if (*v == ':') {
            v++;
            const char *frame = v;
            double frames = 0;
            while (isdigit((unsigned char)*v)) {
                frames = frames * 10 + *v++ - '0';
                if (frames >= ceil(d->fps)) return -1;
            }
            if (v == frame)
                return -1;
            if (*v == '.') {
                v++;
                double sub = number(&v);
                if (!(sub >= 0 && sub < d->subframe))
                    return -1;
                frames += sub / d->subframe;
            }
            if (t->drop) {
                int64_t minutes = (int64_t)a * 60 + m;
                double nominal = ceil(d->fps);
                unsigned skip = nominal >= 60 ? 4 : 2;
                if (s == 0 && (minutes % 10) && frames < skip)
                    return -1;
                frames += round(ms * .001 * nominal) - skip * (minutes - minutes / 10);
                ms = 0;
            }
            ms += frames * 1000 / d->fps;
        }
        if (*space(v))
            return -1;
    } else {
        const char *unit = space(v);
        if (EQ(unit, "h")) ms = a * 3600000;
        else if (EQ(unit, "m")) ms = a * 60000;
        else if (EQ(unit, "s")) ms = a * 1000;
        else if (EQ(unit, "ms")) ms = a;
        else if (EQ(unit, "f")) ms = a * 1000 / d->fps;
        else if (EQ(unit, "t")) ms = a * 1000 / d->tick;
        else if (!*unit && a == 0) ms = 0;
    }
    if (!(ms >= 0 && ms < MM_DOC_FOREVER))
        return -1;
    return llround(ms);
}

static bool interval(struct ttml *t, xmlNodePtr n, struct computed *c, int64_t origin)
{
    const char *start = attr(n, "begin"), *end = attr(n, "end"), *dur = attr(n, "dur");
    int64_t first = *start ? clock_time(t, start) : 0;
    int64_t last = *end && !EQ(end, "indefinite") ? clock_time(t, end) : MM_DOC_FOREVER;
    int64_t length = *dur && !EQ(dur, "indefinite") ? clock_time(t, dur) : MM_DOC_FOREVER;
    if (first < 0 || last < 0 || length < 0) {
        t->d->failed = true;
        return false;
    }
    c->start = origin + first;
    if (origin + last < c->end)
        c->end = origin + last;
    if (c->start + length < c->end)
        c->end = c->start + length;
    return c->start < c->end;
}

static double length(struct ttml *t, const char **v, double base, double em, bool horizontal)
{
    double n = number(v);
    if (!isfinite(n) || fabs(n) > 1000000)
        return NAN;
    const char *unit = *v;
    size_t size = 0;
    double scale = 1;
    if (*unit == '%') { size = 1; scale = base * .01; }
    else if (*unit == 'c') { size = 1; scale = horizontal ? t->d->cell_x : t->d->cell_y; }
    else if (!strncmp(unit, "px", 2)) size = 2;
    else if (!strncmp(unit, "em", 2)) { size = 2; scale = em; }
    else if (!strncmp(unit, "rw", 2)) { size = 2; scale = t->d->width * .01; }
    else if (!strncmp(unit, "rh", 2)) { size = 2; scale = t->d->height * .01; }
    else if (n != 0) return NAN;
    *v = space(unit + size);
    double result = n * scale;
    return fabs(result) <= 1000000 ? result : NAN;
}

static void parameters(struct ttml *t, xmlNodePtr root)
{
    struct mm_document *d = t->d;
    double fps = scalar(attr(root, "frameRate"));
    if (fps >= 1 && fps <= 1000)
        d->fps = fps;
    const char *ratio = attr(root, "frameRateMultiplier");
    if (*ratio) {
        double a = number(&ratio), b = scalar(ratio);
        if (a > 0 && b > 0)
            d->fps *= a / b;
    }
    if (!(d->fps >= .001 && d->fps <= 1000000))
        d->failed = true;
    double sub = scalar(attr(root, "subFrameRate"));
    if (sub >= 1 && sub <= 1000000)
        d->subframe = sub;
    double tick = scalar(attr(root, "tickRate"));
    if (tick >= .001 && tick <= 1e9)
        d->tick = tick;
    else if (isfinite(fps))
        d->tick = d->fps * d->subframe;
    t->drop = EQ(attr(root, "dropMode"), "dropNTSC");
    const char *size = attr(root, "extent");
    if (*size && !EQ(size, "auto")) {
        double w = length(t, &size, d->width, d->cell_x, true);
        double h = length(t, &size, d->height, d->cell_y, false);
        if (w >= 1 && w <= 32768 && h >= 1 && h <= 32768 && !*size) {
            d->width = w;
            d->height = h;
        } else d->failed = true;
    }
    const char *cells = attr(root, "cellResolution");
    double cols = number(&cells), rows = scalar(cells);
    d->cell_x = d->width / (cols >= 1 && cols <= 10000 ? cols : 32);
    d->cell_y = d->height / (rows >= 1 && rows <= 10000 ? rows : 15);
}

static uint32_t opacity(uint32_t color, double alpha)
{
    return (color & 0x00ffffff) | ((uint32_t)round((color >> 24) * alpha) << 24);
}

static void set_padding(struct ttml *t, struct computed *c, const char *v)
{
    float p[4] = {0};
    int count = 0;
    while (*v && count < 4) {
        bool h = (count % 2 == 1) != (c->box.writing != MM_HORIZONTAL);
        double n = length(t, &v, h ? c->box.w : c->box.h, c->font.size, h);
        if (!isfinite(n))
            return;
        p[count++] = n;
    }
    if (!count)
        return;
    if (count < 2) p[1] = p[0];
    if (count < 3) p[2] = p[0];
    if (count < 4) p[3] = p[1];
    static const int sides[][4] = {{0, 1, 2, 3}, {3, 0, 1, 2}, {3, 2, 1, 0}};
    for (int i = 0; i < 4; i++)
        c->box.padding[i] = p[sides[c->box.writing][i]];
}

static const char *font_name(struct mm_document *d, const char *v)
{
    v = space(v);
    if (*v == '\'' || *v == '"')
        v++;
    size_t n = strcspn(v, "',\"");
    while (n && isspace((unsigned char)v[n - 1]))
        n--;
    if (!n || n > 160)
        return "sans-serif";
    if (!strncmp(v, "monospace", 9)) return "monospace";
    if (!strncmp(v, "proportionalSerif", 17)) return "serif";
    if (!strncmp(v, "proportionalSansSerif", 21) || !strncmp(v, "default", 7)) return "sans-serif";
    return mm_doc_string(d, v, n);
}

static unsigned style(struct ttml *t, xmlNodePtr n, struct computed *c, int depth)
{
    unsigned mask = 0;
    if (depth > 24 || !t->budget || t->d->failed) {
        t->d->failed = true;
        return 0;
    }
    t->budget--;
    const char *refs = space(attr(n, "style"));
    while (*refs && !t->d->failed) {
        size_t len = strcspn(refs, " \t\n\r");
        if (!len || len > 256) {
            t->d->failed = true;
            return 0;
        }
        xmlChar id[257];
        memcpy(id, refs, len);
        id[len] = 0;
        xmlNodePtr ref = xmlHashLookup(t->ids, id);
        if (ref && XML_EQ(ref->name, "style") && !foreign(ref))
            mask |= style(t, ref, c, depth + 1);
        refs = space(refs + len);
    }
    struct mm_doc_font *f = &c->font;
    struct mm_doc_geometry *b = &c->box;
    const char *v = attr(n, "writingMode");
    if (*v) {
        b->writing = EQ(v, "tblr") ? MM_VERTICAL_LR :
                     EQ(v, "tbrl") || EQ(v, "tb") ? MM_VERTICAL_RL : MM_HORIZONTAL;
        b->rtl = EQ(v, "rltb") || EQ(v, "rl");
    }
    v = attr(n, "direction");
    if (*v) b->rtl = EQ(v, "rtl");
    v = attr(n, "fontSize");
    if (*v) {
        double x = length(t, &v, f->size, f->size, true);
        double y = *v ? length(t, &v, f->size, f->size, false) : x;
        if (x > 0 && y > 0 && x <= 32768 && y <= 32768) {
            f->size = y;
            f->stretch = fmin(10, fmax(.1, x / y));
            mask |= MM_ANIM_SIZE;
        }
    }
    v = attr(n, "extent");
    if (*v && !EQ(v, "auto")) {
        double w = length(t, &v, t->d->width, f->size, true);
        double h = length(t, &v, t->d->height, f->size, false);
        if (w >= 0 && h >= 0) {
            b->w = w;
            b->h = h;
            b->positioned = true;
        }
    }
    for (xmlAttrPtr a = n->properties; a; a = a->next) {
        const char *k = S(a->name);
        v = value(a);
        if (!*v) continue;
        if (EQ(k, "color")) {
            if (mm_doc_color(v, &f->color)) mask |= MM_ANIM_COLOR;
        } else if (EQ(k, "backgroundColor")) {
            if (XML_EQ(n->name, "span") || XML_EQ(n->name, "set")) {
                if (mm_doc_color(v, &f->background)) mask |= MM_ANIM_BACKGROUND;
            } else if (mm_doc_color(v, &b->fill)) mask |= MM_ANIM_BACKGROUND;
        } else if (EQ(k, "fontFamily")) {
            f->family = font_name(t->d, v);
        } else if (EQ(k, "fontWeight")) {
            f->bold = EQ(v, "bold");
            mask |= MM_ANIM_BOLD;
        } else if (EQ(k, "fontStyle")) {
            f->italic = EQ(v, "italic") || EQ(v, "oblique");
            mask |= MM_ANIM_ITALIC;
        } else if (EQ(k, "textDecoration")) {
            if (strstr(v, "underline")) f->underline = true;
            if (strstr(v, "noUnderline") || EQ(v, "none")) f->underline = false;
            if (strstr(v, "lineThrough")) f->strike = true;
            if (strstr(v, "noLineThrough") || EQ(v, "none")) f->strike = false;
            mask |= MM_ANIM_UNDERLINE;
        } else if (EQ(k, "textOutline")) {
            f->outline = 0;
            if (!EQ(v, "none")) {
                size_t len = strcspn(v, " \r\n\t");
                char color[64] = {0};
                if (len < sizeof(color)) {
                    memcpy(color, v, len);
                    if (mm_doc_color(color, &f->edge_color)) v = space(v + len);
                }
                double px = length(t, &v, f->size, f->size, false);
                if (px > 0) f->outline = px;
            }
        } else if (EQ(k, "letterSpacing")) {
            double px = length(t, &v, f->size, f->size, false);
            if (isfinite(px)) f->spacing = px;
        } else if (EQ(k, "lineHeight")) {
            double px = length(t, &v, f->size, f->size, false);
            if (px >= 0) b->line = px;
        } else if (EQ(k, "ruby")) {
            c->ruby = EQ(v, "container") ? 1 : EQ(v, "text") ? 2 : EQ(v, "delimiter") ? 3 : 0;
        } else if (EQ(k, "rubyPosition")) {
            c->position = EQ(v, "after") ? -1 : 1;
        } else if (EQ(k, "textCombine")) {
            f->combine = EQ(v, "all");
        } else if (EQ(k, "textOrientation")) {
            f->upright = EQ(v, "upright");
        } else if (EQ(k, "origin")) {
            double x = length(t, &v, t->d->width, f->size, true);
            double y = length(t, &v, t->d->height, f->size, false);
            if (isfinite(x) && isfinite(y)) {
                b->x = x;
                b->y = y;
                b->positioned = true;
            }
        } else if (EQ(k, "padding")) {
            set_padding(t, c, v);
        } else if (EQ(k, "textAlign") || EQ(k, "multiRowAlign")) {
            if (!EQ(v, "auto"))
                b->text = EQ(v, "center") ? MM_CENTER :
                    EQ(v, "end") || EQ(v, b->rtl ? "left" : "right") ? MM_END : MM_START;
        } else if (EQ(k, "displayAlign")) {
            b->block = EQ(v, "after") ? MM_END : EQ(v, "center") ? MM_CENTER : MM_START;
        } else if (EQ(k, "visibility")) {
            f->visible = EQ(v, "visible");
            mask |= MM_ANIM_VISIBLE;
        } else if (EQ(k, "display")) {
            c->hidden |= EQ(v, "none");
        } else if (EQ(k, "opacity")) {
            double alpha = scalar(v);
            if (alpha >= 0 && alpha <= 1) c->opacity *= alpha;
        } else if (EQ(k, "overflow")) {
            b->clip = !EQ(v, "visible");
        } else if (EQ(k, "wrapOption")) {
            b->wrap = !EQ(v, "noWrap");
        } else if (EQ(k, "space")) {
            b->preserve = EQ(v, "preserve");
        } else if (EQ(k, "fillLineGap")) {
            b->fill_line = EQ(v, "true");
        } else if (EQ(k, "zIndex")) {
            double z = scalar(v);
            if (z >= -1000000 && z <= 1000000) b->z = z;
        }
    }
    return mask;
}

static unsigned png32(const uint8_t *p)
{
    return ((unsigned)p[0] << 24) | (p[1] << 16) | (p[2] << 8) | p[3];
}

static const struct mm_doc_png *picture(struct ttml *t, const char *ref)
{
    if (!ref || *ref != '#' || !ref[1])
        return NULL;
    xmlChar *key = BAD_CAST (ref + 1);
    struct mm_doc_png *found = xmlHashLookup(t->png, key);
    if (found)
        return found;
    xmlNodePtr n = xmlHashLookup(t->ids, key);
    if (!n || !smpte(n) || !XML_EQ(n->name, "image") ||
        !EQ(attr(n, "imagetype"), "PNG") || !EQ(attr(n, "encoding"), "Base64"))
        return NULL;
    xmlChar *text = xmlNodeGetContent(n);
    if (!text)
        return NULL;
    const char *alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    size_t size = strlen(S(text));
    uint8_t *out = size <= 8 * 1024 * 1024 ? mm_doc_alloc(t->d, size * 3 / 4 + 8) : NULL;
    unsigned bits = 0, remain = 0, pad = 0;
    size_t len = 0;
    if (out) {
        for (const xmlChar *p = text; *p; p++) {
            if (isspace(*p))
                continue;
            if (*p == '=') {
                pad++;
                continue;
            }
            const char *match = strchr(alphabet, *p);
            if (!match || pad) {
                len = 0;
                break;
            }
            bits = bits * 64 + (unsigned)(match - alphabet);
            remain += 6;
            if (remain >= 8) {
                remain -= 8;
                out[len++] = bits >> remain;
            }
        }
    }
    xmlFree(text);
    if (pad > 2 || remain != pad * 2 || len < 45 ||
        memcmp(out, "\211PNG\r\n\032\n\000\000\000\rIHDR", 16))
        return NULL;
    unsigned width = png32(out + 16), height = png32(out + 20);
    if (!width || !height || width > 4096 || height > 4096 || width * height > 8294400)
        return NULL;
    size_t pos = 8;
    bool ended = false, raster = false;
    while (pos + 12 <= len && !ended) {
        unsigned nbytes = png32(out + pos);
        if (nbytes > len - pos - 12)
            return NULL;
        const uint8_t *name = out + pos + 4;
        if (!memcmp(name, "acTL", 4) || !memcmp(name, "fcTL", 4))
            return NULL;
        if (!memcmp(name, "IDAT", 4))
            raster = true;
        if (!memcmp(name, "IEND", 4))
            ended = nbytes == 0;
        pos += 12 + nbytes;
    }
    if (pos != len || !ended || !raster)
        return NULL;
    struct mm_doc_png *png = mm_doc_alloc(t->d, sizeof(*png));
    if (!png)
        return NULL;
    *png = (struct mm_doc_png){ S(out), len, width, height };
    if (xmlHashAddEntry(t->png, key, png))
        return NULL;
    return png;
}

static void animations(struct ttml *t, xmlNodePtr n, struct computed *c)
{
    for (xmlNodePtr k = n->children; k && !t->d->failed; k = k->next) {
        if (k->type != XML_ELEMENT_NODE || foreign(k) || !XML_EQ(k->name, "set"))
            continue;
        struct computed state = *c;
        if (!interval(t, k, &state, c->start))
            continue;
        unsigned mask = style(t, k, &state, 0);
        if (!mask)
            continue;
        struct mm_doc_animation *a = mm_doc_alloc(t->d, sizeof(*a));
        if (!a)
            return;
        *a = (struct mm_doc_animation){ .start = state.start, .end = state.end,
            .font = state.font, .mask = mask, .previous = c->animations };
        c->animations = a;
    }
}

static struct mm_doc_span *text_run(struct ttml *t, struct mm_doc_block *b,
                                    struct computed c, const char *text, bool preserve)
{
    if (c.ruby == 3 || c.hidden)
        return NULL;
    c.font.color = opacity(c.font.color, c.opacity);
    c.font.background = opacity(c.font.background, c.opacity);
    c.font.edge_color = opacity(c.font.edge_color, c.opacity);
    struct mm_doc_span *s = mm_doc_text(t->d, b, c.font, c.start, c.end, text, preserve);
    if (s)
        s->animation = c.animations;
    return s;
}

static void region(struct ttml *t, const char *ref, struct computed *c)
{
    xmlNodePtr r = xmlHashLookup(t->ids, BAD_CAST ref);
    if (!r || foreign(r) || !XML_EQ(r->name, "region"))
        return;
    c->region = mm_doc_string(t->d, ref, strlen(ref));
    c->box.positioned = true;
    c->box.block = MM_START;
    c->box.clip = true;
    style(t, r, c, 0);
    for (xmlNodePtr k = r->children; k; k = k->next) {
        if (k->type == XML_ELEMENT_NODE && XML_EQ(k->name, "style") && !foreign(k))
            style(t, k, c, 0);
    }
}

static int64_t walk(struct ttml *t, xmlNodePtr n, struct computed c, int64_t origin,
                    struct mm_doc_block *block)
{
    if (foreign(n) || t->d->failed || !interval(t, n, &c, origin))
        return origin;
    const char *ref = attr(n, "region");
    if (*ref && (!c.region || !EQ(c.region, ref)))
        region(t, ref, &c);
    style(t, n, &c, 0);
    if (c.hidden || t->d->failed)
        return c.end;
    animations(t, n, &c);
    bool line = XML_EQ(n->name, "p");
    const char *image = attr(n, "backgroundImage");
    if (XML_EQ(n->name, "image"))
        image = attr(n, "src");
    if (*image || line) {
        struct mm_doc_geometry box = c.box;
        box.fill = opacity(box.fill, c.opacity);
        block = mm_doc_paragraph(t->d, box, c.start, c.end);
        if (!block)
            return origin;
        block->region = c.region;
        if (*image) {
            block->image = picture(t, image);
            if (!block->image) {
                t->d->failed = true;
                return origin;
            }
            block->box.positioned = true;
        }
    }
    if (block && XML_EQ(n->name, "br")) {
        text_run(t, block, c, "\n", true);
        return c.end;
    }
    bool sequence = EQ(attr(n, "timeContainer"), "seq");
    int64_t last = c.start;
    bool indefinite = block && block->image;
    bool has_children = false;
    for (xmlNodePtr k = n->children; k && !t->d->failed; k = k->next) {
        if (k->type == XML_TEXT_NODE || k->type == XML_CDATA_SECTION_NODE) {
            if (block && k->content) {
                if (c.ruby == 2 && block->last) {
                    struct mm_doc_block annotation = {0};
                    struct mm_doc_span *note = text_run(t, &annotation, c, S(k->content), c.box.preserve);
                    if (note && annotation.visible) {
                        block->last->ruby = note;
                        block->last->ruby_position = c.position;
                    }
                } else {
                    struct mm_doc_span *run = text_run(t, block, c, S(k->content), c.box.preserve);
                    if (run && *space(run->text))
                        indefinite = true;
                }
            }
            continue;
        }
        if (k->type != XML_ELEMENT_NODE || foreign(k))
            continue;
        if (!XML_EQ(k->name, "div") && !XML_EQ(k->name, "p") &&
            !XML_EQ(k->name, "span") && !XML_EQ(k->name, "br") && !XML_EQ(k->name, "image"))
            continue;
        has_children = true;
        int64_t end = walk(t, k, c, sequence ? last : c.start, block);
        if (end > last)
            last = end;
    }
    if (has_children && !indefinite && !*attr(n, "dur") && !*attr(n, "end")) {
        if (line && block)
            block->end = last;
        return last;
    }
    return c.end;
}

struct mm_document *mm_ttml(const uint8_t *bytes, size_t len)
{
    if (!bytes || !len || len > MM_DOC_MAX)
        return NULL;
    struct mm_document *d = mm_doc_new();
    if (!d)
        return NULL;
    const char *text = NULL;
    if (len >= 2 && ((bytes[0] == 255 && bytes[1] == 254) || (bytes[0] == 254 && bytes[1] == 255))) {
        text = mm_doc_utf16(d, bytes + 2, len - 2, bytes[0] == 255);
        len = text ? strlen(text) : 0;
    } else if (mm_doc_utf8(bytes, len)) {
        text = mm_doc_string(d, S(bytes), len);
    }
    if (!text || d->failed || strstr(text, "<!DOCTYPE") || strstr(text, "<!ENTITY")) {
        mm_doc_free(d);
        return NULL;
    }
    int flags = XML_PARSE_NONET | XML_PARSE_NOERROR | XML_PARSE_NOWARNING | XML_PARSE_COMPACT;
#if LIBXML_VERSION >= 21300
    flags |= XML_PARSE_NO_XXE;
#endif
    xmlDocPtr xml = xmlReadMemory(text, (int)len, NULL, "UTF-8", flags);
    xmlNodePtr root = xml ? xmlDocGetRootElement(xml) : NULL;
    if (!root || foreign(root) || !XML_EQ(root->name, "tt") || xml->intSubset || xml->extSubset) {
        xmlFreeDoc(xml);
        mm_doc_free(d);
        return NULL;
    }
    struct ttml t = { .d = d, .ids = xmlHashCreate(64), .png = xmlHashCreate(8), .budget = 1000000 };
    if (!t.ids || !t.png) d->failed = true;
    identify(&t, root, 0);
    parameters(&t, root);
    struct computed c = { .font = mm_doc_default(d), .box = mm_doc_box(d),
        .opacity = 1, .end = MM_DOC_FOREVER, .position = 1 };
    const char *lang = attr(root, "lang");
    if (*lang && strlen(lang) <= 64)
        d->languages[0].language = mm_doc_string(d, lang, strlen(lang));
    c.box.preserve = EQ(attr(root, "space"), "preserve");
    for (xmlNodePtr n = root->children; n && !d->failed; n = n->next) {
        if (n->type == XML_ELEMENT_NODE && XML_EQ(n->name, "body") && !foreign(n))
            walk(&t, n, c, 0, NULL);
    }
    if (t.png) xmlHashFree(t.png, NULL);
    if (t.ids) xmlHashFree(t.ids, NULL);
    xmlFreeDoc(xml);
    if (!mm_doc_finish(d)) {
        mm_doc_free(d);
        return NULL;
    }
    return d;
}
