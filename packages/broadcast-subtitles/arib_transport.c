// SPDX-License-Identifier: GPL-3.0-or-later
#include "arib_transport.h"

#include <stdlib.h>
#include <string.h>

struct assembly {
    double pts;
    uint8_t *body;
    size_t used;
    unsigned next, last;
};

struct mm_b24_receiver {
    void *opaque;
    mm_b24_output emit;
    size_t retained;
    struct assembly links[256];
};

static bool valid(const uint8_t *part, size_t size)
{
    uint16_t crc = 0;
    for (size_t i = 0; i < size; i++) {
        crc ^= part[i] << 8;
        for (int j = 0; j < 8; j++)
            crc = (crc << 1) ^ (crc & 0x8000 ? 0x1021 : 0);
    }
    return !crc;
}

bool mm_b24_parse(struct mm_b24_group *g, const uint8_t *p, size_t n)
{
    if (!p || n < 5 || n > MM_B24_LIMIT || ((p[0] >> 2) & 31) > MM_B24_LANGS)
        return false;
    *g = (struct mm_b24_group){ .alternate = p[0] & 128, .service = p[0] >> 2 & 31 };
    int timing = p[1] >> 6;
    size_t pos = timing == 2 || (g->service && timing == 1) ? 7 : 2;
    if (!g->service) {
        if (pos >= n || !p[pos] || p[pos] > MM_B24_LANGS)
            return false;
        int count = p[pos++];
        for (int i = 0; i < count; i++) {
            if (n - pos < 5)
                return false;
            unsigned selector = p[pos++];
            unsigned mode = selector & 15;
            struct mm_b24_language *language = &g->languages[selector >> 5];
            if (mode >= 12 && mode <= 14)
                pos++;
            if (n - pos < 4 || language->name[0])
                return false;
            for (int j = 0; j < 3; j++) {
                int c = p[pos++] | 32;
                if (c < 'a' || c > 'z')
                    return false;
                language->name[j] = c;
            }
            unsigned style = p[pos++];
            language->format = style >> 4;
            language->encoding = style >> 2 & 3;
            language->rollup = style & 3;
        }
    }
    if (pos + 3 > n || mm_b24_u24(p + pos) != n - pos - 3)
        return false;
    pos += 3;
    g->units = p + pos;
    g->bytes = n - pos;
    size_t units = 0, text = 0;
    while (pos < n) {
        if (n - pos < 5 || p[pos] != 0x1f || ++units > 1024)
            return false;
        unsigned length = mm_b24_u24(p + pos + 2);
        if (p[pos + 1] == 0x20 && (text += length) > 32768)
            return false;
        pos += 5;
        if (length > n - pos)
            return false;
        pos += length;
    }
    return true;
}

static void drop(struct mm_b24_receiver *r, struct assembly *a)
{
    r->retained -= a->used;
    free(a->body);
    *a = (struct assembly){0};
}

struct mm_b24_receiver *mm_b24_open(void *opaque, mm_b24_output output)
{
    struct mm_b24_receiver *r = calloc(1, sizeof(*r));
    if (r) {
        r->opaque = opaque;
        r->emit = output;
    }
    return r;
}

void mm_b24_reset(struct mm_b24_receiver *r)
{
    if (r)
        for (int i = 0; i < 256; i++)
            drop(r, &r->links[i]);
}

void mm_b24_close(struct mm_b24_receiver *r)
{
    mm_b24_reset(r);
    free(r);
}

void mm_b24_push(struct mm_b24_receiver *r, double pts, const uint8_t *p, size_t n)
{
    if (!r || !p || n < 3 || p[0] != 0x80 || p[1] != 0xff)
        return;
    size_t pos = 3 + (p[2] & 15);
    while (pos + 7 <= n) {
        const uint8_t *part = p + pos;
        unsigned id = part[0], link = part[1], last = part[2];
        size_t size = part[3] * 256 + part[4];
        struct assembly *a = &r->links[id];
        pos += size + 7;
        if (pos > n || ((id >> 2) & 31) > MM_B24_LANGS ||
            !size || link > last || !valid(part, size + 7)) {
            drop(r, a);
            continue;
        }
        if (!link) {
            drop(r, a);
            a->last = last;
            a->pts = pts;
        }
        size_t added = size + !link;
        if (link != a->next || last != a->last || added + r->retained > MM_B24_LIMIT) {
            drop(r, a);
            continue;
        }
        uint8_t *body = realloc(a->body, a->used + added);
        if (!body) {
            drop(r, a);
            continue;
        }
        a->body = body;
        body[0] = id;
        memcpy(body + a->used + !link, part + 5, size);
        a->used += added;
        r->retained += added;
        a->next++;
        if (link == last) {
            struct mm_b24_group group;
            if (mm_b24_parse(&group, body, a->used))
                r->emit(r->opaque, a->pts, &group, body, a->used);
            drop(r, a);
        }
    }
}
