// SPDX-License-Identifier: GPL-3.0-or-later
#include "document.h"
#include <ctype.h>
#include <limits.h>
#include <math.h>
#include <stdlib.h>
#include <string.h>
#include <libxml/hash.h>

#define EQ(a, b) (!strcmp((a), (b)))

struct tag {
    const char *name, *id, *cls, *style, *color, *face, *dir, *align, *size, *start, *end;
    bool close;
};

struct style {
    struct mm_doc_font font;
    struct mm_doc_geometry box;
    const char *title, *language;
};

struct rule {
    const char *declarations;
    struct rule *next;
    int order;
};

struct parse {
    struct mm_document *d;
    xmlHashTablePtr sheet;
    int rules;
    size_t work;
    struct mm_doc_block *speaker[MM_DOC_TRACKS + 1], *current, *first;
    struct style paragraph, stack[49];
    const char *tags[49];
    int depth;
    int64_t start, end, duration;
    bool body, root;
};

static char *trim(char *s)
{
    while (isspace((unsigned char)*s))
        s++;
    size_t n = strlen(s);
    while (n && isspace((unsigned char)s[n - 1]))
        s[--n] = 0;
    return s;
}

static char *lower(char *s)
{
    for (char *p = s; *p; p++)
        *p = tolower((unsigned char)*p);
    return s;
}

static bool eqi(const char *a, const char *b)
{
    while (*a && *b && tolower((unsigned char)*a) == tolower((unsigned char)*b)) {
        a++;
        b++;
    }
    return !*a && !*b;
}

static char *find_close(char *s, const char *what)
{
    size_t n = strlen(what);
    for (; *s; s++) {
        if (*s != '<' || s[1] != '/')
            continue;
        size_t i = 0;
        while (i < n && tolower((unsigned char)s[2 + i]) == what[i])
            i++;
        if (i == n && (s[i + 2] == '>' || isspace((unsigned char)s[i + 2])))
            return s;
    }
    return s;
}

struct entity {
    const char *name;
    unsigned code;
};

static int compare_name(const void *key, const void *value)
{
    const struct entity *entity = value;
    return strcmp(key, entity->name);
}

static char *entities(char *text)
{
    static const struct entity named[] = {
#include "sami_entities.h"
    };
    char *result = text, *out = text;
    while (*text) {
        if (*text == '&') {
            size_t n = 1;
            while (n < 33 && (isalnum((unsigned char)text[n]) || text[n] == '#'))
                n++;
            if (n > 1 && (text[n] == ';' || (n == 5 && !memcmp(text, "&nbsp", 5)))) {
                char saved = text[n];
                text[n] = 0;
                unsigned code = 0;
                if (text[1] == '#') {
                    bool hex = text[2] == 'x' || text[2] == 'X';
                    char *end;
                    unsigned long num = strtoul(text + (hex ? 3 : 2), &end, hex ? 16 : 10);
                    if (!*end && num <= 0x10ffff)
                        code = num;
                } else {
                    const struct entity *entity = bsearch(text + 1, named, sizeof(named) / sizeof(*named),
                                                          sizeof(*named), compare_name);
                    if (entity)
                        code = entity->code;
                }
                text[n] = saved;
                char bytes[4];
                int count = mm_doc_scalar(code, bytes);
                if (count) {
                    memcpy(out, bytes, count);
                    out += count;
                    text += n + (saved == ';');
                    continue;
                }
            }
        }
        *out++ = *text++;
    }
    *out = 0;
    return result;
}

static struct tag parse_tag(char *s)
{
    struct tag tag = {0};
    s = trim(s);
    if (*s == '/') {
        tag.close = true;
        s++;
    }
    char *p = s;
    while (*p && !isspace((unsigned char)*p) && *p != '/')
        p++;
    if (*p) *p++ = 0;
    tag.name = lower(s);
    while (*p) {
        while (*p && (isspace((unsigned char)*p) || *p == '/')) p++;
        char *name = p;
        while (*p && !isspace((unsigned char)*p) && *p != '=') p++;
        char *end = p;
        while (isspace((unsigned char)*p)) p++;
        if (*p != '=')
            continue;
        p++;
        *end = 0;
        lower(name);
        while (isspace((unsigned char)*p)) p++;
        char quote = (*p == '"' || *p == '\'') ? *p++ : 0;
        char *value = p;
        while (*p && (quote ? *p != quote : !isspace((unsigned char)*p))) p++;
        if (*p) *p++ = 0;
        value = trim(entities(value));
        if (EQ(name, "class")) tag.cls = value;
        if (EQ(name, "id")) tag.id = value;
        if (EQ(name, "start")) tag.start = value;
        if (EQ(name, "end")) tag.end = value;
        if (EQ(name, "color")) tag.color = value;
        if (EQ(name, "face")) tag.face = value;
        if (EQ(name, "align")) tag.align = value;
        if (EQ(name, "style")) tag.style = value;
        if (EQ(name, "dir")) tag.dir = value;
        if (EQ(name, "size")) tag.size = value;
    }
    return tag;
}

static void stylesheet(struct parse *p, char *s)
{
    char *out = s;
    for (char *v = s; *v;) {
        if (!strncmp(v, "<!--", 4)) v += 4;
        else if (!strncmp(v, "-->", 3)) v += 3;
        else if (!strncmp(v, "/*", 2)) {
            char *end = strstr(v + 2, "*/");
            if (!end) break;
            v = end + 2;
        } else *out++ = *v++;
    }
    *out = 0;
    char *brace;
    while ((brace = strchr(s, '{'))) {
        *brace++ = 0;
        char *after = strchr(brace, '}');
        if (!after)
            break;
        *after++ = 0;
        char *selector = s;
        s = after;
        while (selector) {
            char *next = strchr(selector, ',');
            if (next)
                *next++ = 0;
            const char *name = lower(trim(selector));
            selector = next;
            if (!*name || strlen(name) > 160 || strpbrk(name, " \t\r\n:()[]"))
                continue;
            if (++p->rules > 1024) {
                p->d->failed = true;
                return;
            }
            struct rule *rule = mm_doc_alloc(p->d, sizeof(*rule));
            if (!rule)
                return;
            *rule = (struct rule){ .declarations = brace, .order = p->rules };
            struct rule *old = xmlHashLookup(p->sheet, BAD_CAST name);
            if (old) {
                while (old->next)
                    old = old->next;
                old->next = rule;
            } else if (xmlHashAddEntry(p->sheet, BAD_CAST name, rule)) {
                p->d->failed = true;
            }
        }
    }
}

static double css_length(const char *value, double em)
{
    char *suffix;
    double n = strtod(value, &suffix);
    if (suffix == value || !isfinite(n))
        return NAN;
    if (eqi(suffix, "%")) n /= 100;
    else if (eqi(suffix, "pt")) n /= 18;
    else if (eqi(suffix, "px")) n /= 24;
    else if (*suffix && !eqi(suffix, "em")) return NAN;
    return fabs(n) <= 8 && fabs(em * n) <= 32768 ? n * em : NAN;
}

static void property(struct parse *p, struct style *s, const char *key, const char *v)
{
    struct mm_doc_font *f = &s->font;
    if (!v || !*v)
        return;
    if (EQ(key, "color")) {
        mm_doc_color(v, &f->color);
    } else if (EQ(key, "background") || EQ(key, "background-color")) {
        mm_doc_color(v, &f->background);
    } else if (EQ(key, "font-weight")) {
        f->bold = eqi(v, "bold") || (*v >= '6' && *v <= '9');
    } else if (EQ(key, "font-style")) {
        f->italic = eqi(v, "italic") || eqi(v, "oblique");
    } else if (EQ(key, "font-family") && !strpbrk(v, "{}\\()")) {
        f->family = mm_doc_string(p->d, v, strcspn(v, ","));
    } else if (EQ(key, "font-size")) {
        double n = css_length(v, f->size);
        if (n >= .1 * f->size) f->size = n;
    } else if (EQ(key, "letter-spacing")) {
        double n = css_length(v, f->size);
        if (isfinite(n)) f->spacing = n;
    } else if (EQ(key, "line-height")) {
        double n = css_length(v, f->size);
        if (n > 0) s->box.line = n;
    } else if (EQ(key, "text-decoration")) {
        f->underline = eqi(v, "underline");
        f->strike = eqi(v, "line-through");
    } else if (EQ(key, "direction")) {
        s->box.rtl = eqi(v, "rtl");
    } else if (EQ(key, "text-align")) {
        s->box.text = eqi(v, "center") ? MM_CENTER :
            (eqi(v, "end") || eqi(v, s->box.rtl ? "left" : "right")) ? MM_END : MM_START;
    } else if (EQ(key, "white-space")) {
        s->box.preserve = eqi(v, "pre") || eqi(v, "pre-wrap");
        s->box.wrap = !eqi(v, "nowrap") && !eqi(v, "pre");
    } else if (EQ(key, "name")) {
        s->title = mm_doc_string(p->d, v, strlen(v));
    } else if (EQ(key, "lang")) {
        s->language = mm_doc_string(p->d, v, strlen(v));
    } else if (!strncmp(key, "margin-", 7)) {
        static const char *sides[] = { "top", "right", "bottom", "left" };
        double n = css_length(v, f->size);
        for (int i = 0; i < 4; i++)
            if (EQ(key + 7, sides[i]) && isfinite(n)) s->box.padding[i] = n;
    }
}

static void declarations(struct parse *p, struct style *s, const char *css)
{
    size_t len = strlen(css);
    if (len > p->work) {
        p->d->failed = true;
        return;
    }
    p->work -= len;
    while (*css && !p->d->failed) {
        size_t n = strcspn(css, ";");
        char token[320];
        const char *start = css;
        css += n + (css[n] == ';');
        if (n >= sizeof(token))
            continue;
        memcpy(token, start, n);
        token[n] = 0;
        char *value = strchr(token, ':');
        if (!value) continue;
        *value++ = 0;
        char *name = lower(trim(token));
        value = trim(value);
        n = strlen(value);
        if (n >= 2 && (*value == '"' || *value == '\'') && value[n - 1] == *value) {
            value[n - 1] = 0;
            value++;
        }
        property(p, s, name, value);
    }
}

static int apply(struct parse *p, struct style *s, const char *tag, char prefix, const char *name)
{
    size_t n = strlen(tag), m = name ? strlen(name) : 0;
    if (n > 32 || m > 128 || (prefix && !m))
        return INT_MAX;
    char selector[162];
    memcpy(selector, tag, n);
    if (prefix)
        selector[n++] = prefix;
    if (m)
        memcpy(selector + n, name, m);
    selector[n + m] = 0;
    struct rule *r = xmlHashLookup(p->sheet, BAD_CAST lower(selector));
    int priority = r ? r->order : INT_MAX;
    for (; r && !p->d->failed; r = r->next)
        declarations(p, s, r->declarations);
    return priority;
}

static int attributes(struct parse *p, struct style *s, struct tag tag)
{
    const char *n = tag.name;
    if (EQ(n, "strong") || EQ(n, "b")) s->font.bold = true;
    if (EQ(n, "i") || EQ(n, "em")) s->font.italic = true;
    if (EQ(n, "u")) s->font.underline = true;
    if (EQ(n, "s") || EQ(n, "strike")) s->font.strike = true;
    property(p, s, "color", tag.color);
    property(p, s, "font-family", tag.face);
    property(p, s, "direction", tag.dir);
    property(p, s, "text-align", tag.align);
    if (tag.size && strlen(tag.size) <= 5) {
        char *end;
        long idx = strtol(tag.size, &end, 10);
        if (tag.size != end && !*end) {
            if (*tag.size == '+' || *tag.size == '-') idx += 3;
            const float scale[] = { .625, .8, 1, 1.125, 1.5, 2, 3 };
            s->font.size = fmin(32768, s->font.size * scale[idx < 1 ? 0 : idx > 7 ? 6 : idx - 1]);
        }
    }
    apply(p, s, n, 0, NULL);
    int priority = apply(p, s, "", '.', tag.cls);
    int specific = apply(p, s, n, '.', tag.cls);
    apply(p, s, "", '#', tag.id);
    apply(p, s, n, '#', tag.id);
    if (tag.style && strlen(tag.style) <= 2048)
        declarations(p, s, tag.style);
    return specific < priority ? specific : priority;
}

static unsigned language(struct parse *p, struct tag tag, struct style s, int priority)
{
    if (!tag.cls || !*tag.cls)
        return 0;
    struct mm_document *d = p->d;
    for (unsigned i = 0; i < d->tracks; i++) {
        if (eqi(tag.cls, d->languages[i].name))
            return d->languages[i].channel;
    }
    if (d->tracks == MM_DOC_TRACKS || strlen(tag.cls) > 128) {
        d->failed = true;
        return 0;
    }
    unsigned at = d->tracks++;
    while (at && d->languages[at - 1].priority > priority) {
        d->languages[at] = d->languages[at - 1];
        at--;
    }
    d->languages[at] = (struct mm_doc_language){ .channel = d->tracks, .name = tag.cls,
        .priority = priority, .language = s.language, .title = s.title ? s.title : tag.cls };
    return d->tracks;
}

static void paragraph(struct parse *p, struct tag tag)
{
    struct style s = p->paragraph;
    int priority = attributes(p, &s, tag);
    unsigned channel = language(p, tag, s, priority);
    bool speaker = tag.id && eqi(tag.id, "source");
    if (speaker && p->speaker[channel])
        p->speaker[channel]->end = p->start;
    struct mm_doc_block *b = mm_doc_paragraph(p->d, s.box, p->start, speaker ? MM_DOC_FOREVER : p->end);
    if (!b)
        return;
    b->channel = channel;
    b->speaker = speaker;
    if (speaker)
        p->speaker[channel] = b;
    if (!p->first)
        p->first = b;
    p->current = b;
    p->depth = 0;
    p->stack[0] = s;
}

static void finish_interval(struct parse *p, int64_t next)
{
    for (struct mm_doc_block *b = p->first; b; b = b->next) {
        if (b->speaker)
            continue;
        if (b->end > next) b->end = next;
        if (b->end > p->duration && p->duration > b->start) b->end = p->duration;
    }
    p->current = p->first = NULL;
    p->depth = 0;
}

static int64_t milliseconds(const char *v)
{
    if (!v || !*v)
        return -1;
    char *end;
    double n = strtod(v, &end);
    return end != v && !*end && n >= 0 && n < MM_DOC_FOREVER ? llround(n) : -1;
}

static void sync_tag(struct parse *p, struct tag tag)
{
    int64_t start = milliseconds(tag.start);
    int64_t end = tag.end ? milliseconds(tag.end) : MM_DOC_FOREVER;
    if (start < 0 || p->start > start || start >= end) {
        p->d->failed = true;
        return;
    }
    if (start != p->start) {
        finish_interval(p, start);
        p->start = start;
        p->end = end;
    } else if (p->end > end) {
        p->end = end;
        for (struct mm_doc_block *b = p->first; b; b = b->next)
            if (!b->speaker) b->end = end;
    }
    p->depth = 0;
    p->current = NULL;
}

static void caption(struct parse *p, char *text, bool line)
{
    if (!p->body || p->start < 0)
        return;
    if (!p->current) {
        if (line || !*trim(text))
            return;
        paragraph(p, (struct tag){ .name = "p" });
    }
    struct style s = p->stack[p->depth];
    if (p->current)
        mm_doc_text(p->d, p->current, s.font, p->start, p->current->end,
                    line ? "\n" : entities(text), line || s.box.preserve);
}

static void markup(struct parse *p, struct tag t)
{
    const char *n = t.name;
    if (EQ(n, "sami")) {
        p->root = true;
    } else if (EQ(n, "body")) {
        p->body = !t.close;
        if (p->body)
            attributes(p, &p->paragraph, t);
    } else if (p->body && EQ(n, "sync")) {
        if (!t.close) sync_tag(p, t);
        else p->current = NULL;
    } else if (p->body && p->start >= 0) {
        if (EQ(n, "p")) {
            if (!t.close) paragraph(p, t);
            else p->current = NULL;
        } else if (EQ(n, "br") && !t.close) {
            caption(p, NULL, true);
        } else if (EQ(n, "font") || EQ(n, "b") || EQ(n, "strong") || EQ(n, "i") ||
                   EQ(n, "em") || EQ(n, "span") || EQ(n, "u") || EQ(n, "s") ||
                   EQ(n, "strike") || EQ(n, "big") || EQ(n, "small")) {
            if (!t.close) {
                if (!p->current) paragraph(p, (struct tag){ .name = "p" });
                if (p->depth >= 48) {
                    p->d->failed = true;
                    return;
                }
                struct style s = p->stack[p->depth];
                attributes(p, &s, t);
                p->tags[++p->depth] = n;
                p->stack[p->depth] = s;
            } else {
                for (int i = p->depth; i; i--) {
                    if (EQ(p->tags[i], n)) {
                        p->depth = i - 1;
                        break;
                    }
                }
            }
        }
    }
}

static void metrics(struct parse *p, char *s)
{
    char *value = strstr(lower(s), "duration");
    if (!value) return;
    value = strchr(value + 8, ':');
    if (!value) return;
    value = trim(value + 1);
    value[strspn(value, "0123456789.")] = 0;
    int64_t duration = milliseconds(value);
    if (duration > 0) p->duration = duration;
}

struct mm_document *mm_sami(const uint8_t *bytes, size_t len)
{
    if (!bytes || !len || len > MM_DOC_MAX)
        return NULL;
    struct mm_document *d = mm_doc_new();
    if (!d)
        return NULL;
    struct parse p = { .d = d, .sheet = xmlHashCreate(32), .work = 32 * 1024 * 1024,
        .start = -1, .duration = MM_DOC_FOREVER,
        .paragraph = { .font = mm_doc_default(d), .box = mm_doc_box(d) } };
    p.paragraph.font.outline = 1.5;
    p.paragraph.box.padding[2] = p.paragraph.box.h * .06;
    char *cursor = NULL;
    if (len >= 2 && ((bytes[0] == 255 && bytes[1] == 254) || (bytes[0] == 254 && bytes[1] == 255)))
        cursor = (char *)mm_doc_utf16(d, bytes + 2, len - 2, bytes[0] == 255);
    else if (mm_doc_utf8(bytes, len))
        cursor = (char *)mm_doc_string(d, (const char *)bytes, len);
    if (!p.sheet || !cursor)
        d->failed = true;

    // SYNC and P may be left open. A document-sized HTML tree would treat
    // thousands of sequential cues as nested, eventually losing the tail.
    while (!d->failed && *cursor) {
        char *start = strchr(cursor, '<');
        if (start) *start = 0;
        if (*cursor) caption(&p, cursor, false);
        if (!start) break;
        cursor = start + 1;
        if (!strncmp(cursor, "!--", 3)) {
            char *end = strstr(cursor + 3, "-->");
            if (!end) break;
            cursor = end + 3;
            continue;
        }
        char quote = 0, *end = cursor;
        while (*end) {
            if (quote) {
                if (*end == quote) quote = 0;
            } else if (*end == '"' || *end == '\'') quote = *end;
            else if (*end == '>') break;
            end++;
        }
        if (!*end || end - cursor > 65536) {
            d->failed = true;
            break;
        }
        *end = 0;
        struct tag tag = parse_tag(cursor);
        cursor = end + 1;
        if (!tag.close && (EQ(tag.name, "style") || EQ(tag.name, "samiparam") ||
                           EQ(tag.name, "script") || EQ(tag.name, "title"))) {
            char *next = find_close(cursor, tag.name);
            if (!*next) {
                d->failed = true;
                break;
            }
            *next = 0;
            if (EQ(tag.name, "style")) stylesheet(&p, cursor);
            else if (EQ(tag.name, "samiparam")) metrics(&p, cursor);
            *next = '<';
            cursor = next;
        } else {
            markup(&p, tag);
        }
    }
    finish_interval(&p, MM_DOC_FOREVER);
    if (p.sheet) xmlHashFree(p.sheet, NULL);
    bool dialogue = false;
    for (struct mm_doc_block *b = d->first; b; b = b->next) {
        if (b->speaker && b->end > p.duration && p.duration > b->start) b->end = p.duration;
        dialogue |= b->visible && !b->speaker;
    }
    if (!p.root || !dialogue || !mm_doc_finish(d)) {
        mm_doc_free(d);
        return NULL;
    }
    return d;
}
