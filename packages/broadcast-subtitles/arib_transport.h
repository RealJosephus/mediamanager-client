// SPDX-License-Identifier: GPL-3.0-or-later
#pragma once

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

enum { MM_B24_LANGS = 8, MM_B24_LIMIT = 1024 * 1024 };

struct mm_b24_language {
    char name[4];
    uint8_t format, encoding, rollup;
};

struct mm_b24_group {
    bool alternate;
    int service; // 0 is management, 1..8 are language tags plus one
    struct mm_b24_language languages[MM_B24_LANGS];
    const uint8_t *units;
    size_t bytes;
};

// The complete envelope is the group identifier followed by the
// reassembled body. Every transmitted link is checked before delivery.
typedef void (*mm_b24_output)(void *opaque, double pts, const struct mm_b24_group *group,
                              const uint8_t *data, size_t size);
struct mm_b24_receiver;
struct mm_b24_receiver *mm_b24_open(void *opaque, mm_b24_output output);
void mm_b24_reset(struct mm_b24_receiver *receiver);
void mm_b24_close(struct mm_b24_receiver *receiver);
void mm_b24_push(struct mm_b24_receiver *receiver, double pts, const uint8_t *p, size_t n);
bool mm_b24_parse(struct mm_b24_group *group, const uint8_t *p, size_t n);
static inline unsigned mm_b24_u24(const uint8_t *p)
{
    return p[0] * 65536 + p[1] * 256 + p[2];
}
