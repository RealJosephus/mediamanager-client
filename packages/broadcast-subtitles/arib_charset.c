// SPDX-License-Identifier: GPL-3.0-or-later
#include "arib_charset.h"
#include "arib_jis.h"
#include "arib_tables.h"

static void preset(struct b24_charset *ch, unsigned macro)
{
    static const unsigned normal[16][3] = {
        {0x42, 0x4a, 0x30}, {0x42, 0x31, 0x30}, {0x42, 0x141, 0x30},
        {0x32, 0x34, 0x35}, {0x32, 0x33, 0x35}, {0x32, 0x141, 0x35},
        {0x141, 0x142, 0x143}, {0x144, 0x145, 0x146}, {0x147, 0x148, 0x149},
        {0x14a, 0x14b, 0x14c}, {0x14d, 0x14e, 0x14f},
        {0x42, 0x142, 0x30}, {0x42, 0x143, 0x30}, {0x42, 0x144, 0x30},
        {0x31, 0x30, 0x4a}, {0x4a, 0x32, 0x141},
    };
    const unsigned *g = normal[macro];
    *ch = (struct b24_charset){ .g = {g[0], g[1], g[2], B24_MACRO}, .gr = 2, .shift = -1 };
}

void mm_b24_alphabet(struct b24_charset *ch, bool mobile, bool latin)
{
    preset(ch, 0);
    if (latin)
        *ch = (struct b24_charset){ .g = {0x4a, 0x4a, 0x4b, 0x4c}, .gr = 2, .shift = -1 };
    else if (mobile) {
        ch->g[0] = 0x141;
        ch->g[2] = 0x42;
    }
}

size_t mm_b24_escape(struct b24_charset *ch, const uint8_t *p, size_t n)
{
    if (!n)
        return 0;
    switch (*p) {
    case 0x6e: ch->gl = 2; return 1;
    case 0x6f: ch->gl = 3; return 1;
    case 0x7e: ch->gr = 1; return 1;
    case 0x7d: ch->gr = 2; return 1;
    case 0x7c: ch->gr = 3; return 1;
    }
    size_t i = *p == 0x24;
    if (i == n)
        return 0;
    int slot = 0;
    if (p[i] >= 0x28 && p[i] <= 0x2b)
        slot = p[i++] - 0x28;
    else if (!i)
        return 0;
    if (i == n)
        return 0;
    bool drcs = p[i] == 0x20;
    i += drcs;
    if (i == n || p[i] < 0x30 || p[i] > 0x7e)
        return 0;
    ch->g[slot] = (drcs ? B24_DRCS : 0) | p[i++];
    return i;
}

static void kanji(struct b24_letter *out, unsigned set, unsigned high, unsigned low)
{
    unsigned y = high - 0x21, x = low - 0x21;
    if (set == 0x39 || set == 0x3a) {
        unsigned plane = set == 0x39 ? 1 : 2;
        out->code = plane == 1 ? b24_jis1[y][x] : b24_jis2[y][x];
        for (size_t j = 0; j < sizeof(b24_combining) / sizeof(*b24_combining); j++) {
            const uint16_t *pair = b24_combining[j];
            if (pair[0] == plane && pair[1] == y && pair[2] == x)
                out->combining = pair[3];
        }
    } else if (high >= 0x75) {
        out->code = b24_symbols[(high - 0x75) * 94 + x];
    } else {
        out->code = b24_jis0[y][x];
    }
    out->nonspacing = (high == 0x21 && low >= 0x2b && low <= 0x32) ||
                      (high == 0x22 && low == 0x7e);
}

size_t mm_b24_letter(struct b24_charset *ch, const uint8_t *p, size_t n, bool latin,
                     struct b24_letter *letter)
{
    if (!n || (p[0] & 127) < 0x21 || (p[0] & 127) > 0x7e)
        return 0;
    unsigned slot = ch->shift >= 0 ? (unsigned)ch->shift : p[0] & 128 ? ch->gr : ch->gl;
    ch->shift = -1;
    unsigned set = ch->g[slot], a = p[0] & 127, index = a - 0x21;
    *letter = (struct b24_letter){ .code = 0xfffd };
    switch (set) {
    case 0x39: case 0x3a: case 0x3b: case 0x42: case 0x140: {
        if (n < 2)
            return 0;
        unsigned b = p[1] & 127;
        if (b < 0x21 || b > 0x7e)
            return 0;
        if (set == 0x140)
            letter->drcs = a * 256 + b;
        else
            kanji(letter, set, a, b);
        return 2;
    }
    case 0x4a: case 0x36: letter->code = latin ? a : b24_ascii[index]; break;
    case 0x30: case 0x37: letter->code = b24_hiragana[index]; break;
    case 0x31: case 0x38: letter->code = b24_katakana[index]; break;
    case 0x49: if (index < 63) letter->code = 0xff61 + index; break;
    case 0x4b: letter->code = b24_latin[index]; break;
    case 0x4c: letter->code = b24_special[index]; break;
    case B24_MACRO:
        if (a >= 0x60 && a < 0x70)
            preset(ch, a - 0x60);
        letter->code = 0;
        break;
    default:
        if (set >= 0x141 && set <= 0x14f)
            letter->drcs = 65536 + (set - 0x141) * 94 + index;
        break;
    }
    return 1;
}

size_t mm_b24_utf8(const uint8_t *p, size_t n, uint32_t *code)
{
    if (!n)
        return 0;
    uint8_t lead = *p;
    if (lead < 128) {
        *code = lead;
        return 1;
    }
    if (lead < 0xc2 || lead >= 0xf5)
        return 0;
    size_t bytes = lead < 0xe0 ? 2 : lead < 0xf0 ? 3 : 4;
    if (n < bytes)
        return 0;
    uint32_t result = lead & (127 >> bytes);
    for (size_t i = 1; i < bytes; i++) {
        if ((p[i] & 0xc0) != 0x80)
            return 0;
        result = result * 64 + (p[i] & 63);
    }
    if ((bytes == 3 && result < 0x800) || (bytes == 4 && result < 0x10000) ||
        result > 0x10ffff || (result >= 0xd800 && result <= 0xdfff))
        return 0;
    *code = result;
    return bytes;
}
