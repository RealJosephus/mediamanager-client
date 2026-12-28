// SPDX-License-Identifier: GPL-3.0-or-later
#pragma once

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

enum { B24_DRCS = 0x100, B24_MACRO = 0x170 };
struct b24_charset {
    unsigned g[4], gl, gr;
    int shift;
};

struct b24_letter {
    uint32_t code, combining;
    bool nonspacing;
    unsigned drcs;
};

void mm_b24_alphabet(struct b24_charset *ch, bool mobile, bool latin);
size_t mm_b24_escape(struct b24_charset *ch, const uint8_t *data, size_t length);
size_t mm_b24_letter(struct b24_charset *ch, const uint8_t *data, size_t len, bool latin,
                     struct b24_letter *letter);
size_t mm_b24_utf8(const uint8_t *data, size_t len, uint32_t *code);
