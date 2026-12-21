// SPDX-License-Identifier: GPL-3.0-or-later
#pragma once

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

// Read a single bounded window of an indexed Cluster. A trailing element
// may continue beyond the window. Only a complete, independent block can
// be handed to the decoder.
struct preview_span {
    const uint8_t *data;
    size_t size;
};

enum preview_field { PREVIEW_NUMBER, PREVIEW_SIZE, PREVIEW_ID };

static inline bool preview_vint(struct preview_span *src, enum preview_field field, uint64_t *value)
{
    bool id = field == PREVIEW_ID;
    if (!src->size || !*src->data)
        return false;
    int width = 1;
    unsigned marker = 0x80;
    while (!(*src->data & marker)) {
        marker >>= 1;
        width++;
    }
    if ((size_t)width > src->size || (id && width > 4))
        return false;
    uint64_t v = *src->data & (id ? 0xff : marker - 1);
    for (int n = 1; n < width; ++n)
        v = (v << 8) | src->data[n];
    src->data += width;
    src->size -= width;
    *value = field == PREVIEW_SIZE && v == (UINT64_C(1) << (7 * width)) - 1 ? UINT64_MAX : v;
    return true;
}

static inline bool preview_element(struct preview_span *src, uint64_t *id,
                                   struct preview_span *body)
{
    uint64_t size;
    if (!preview_vint(src, PREVIEW_ID, id) || !preview_vint(src, PREVIEW_SIZE, &size) ||
        size > src->size)
        return false;
    *body = (struct preview_span){src->data, (size_t)size};
    src->data += size;
    src->size -= size;
    return true;
}

static inline bool preview_boundary(uint64_t id)
{
    return id == 0x1f43b675 || id == 0x1c53bb6b || id == 0x18538067 || id == 0x1a45dfa3 ||
           id == 0x114d9b74 || id == 0x1549a966 || id == 0x1654ae6b || id == 0x1941a469 ||
           id == 0x1043a770 || id == 0x1254c367;
}

static inline bool preview_group(struct preview_span group, struct preview_span *block,
                                 const uint8_t **position)
{
    bool found = false;
    while (group.size) {
        uint64_t id;
        struct preview_span body;
        const uint8_t *start = group.data;
        if (!preview_element(&group, &id, &body) || id == 0xfb || id == 0xa4 ||
            id == 0xa0 || id == 0xa3 || id == 0xa2 || id == 0xaf || id == 0xe7 ||
            preview_boundary(id))
            return false; // ReferenceBlock or CodecState
        if (id == 0xa1) {
            if (found)
                return false;
            *block = body;
            *position = start;
            found = true;
        }
    }
    return found;
}

static inline struct preview_span preview_first_frame(struct preview_span src, int lacing)
{
    const struct preview_span none = {0};
    if (!lacing || !src.size)
        return src;
    unsigned count = *src.data++ + 1;
    src.size--;
    if (count < 2)
        return none;
    if (lacing == 2) {
        if (src.size % count)
            return none;
        return (struct preview_span){src.data, src.size / count};
    }
    size_t first = 0, total = 0;
    int64_t length = 0;
    for (unsigned i = 0; i < count - 1; ++i) {
        if (lacing == 1) {
            length = 0;
            int n;
            do {
                if (!src.size)
                    return none;
                n = *src.data++;
                src.size--;
                length += n;
            } while (n == 255);
        } else {
            size_t before = src.size;
            uint64_t field;
            if (!preview_vint(&src, PREVIEW_NUMBER, &field))
                return none;
            int bits = 7 * (before - src.size);
            int64_t bias = (INT64_C(1) << (bits - 1)) - 1;
            length = i ? length + (int64_t)field - bias : (int64_t)field;
        }
        if (length <= 0 || total >= src.size || (uint64_t)length >= src.size - total)
            return none;
        if (!i)
            first = (size_t)length;
        total += (size_t)length;
    }
    return (struct preview_span){src.data, first};
}

static inline struct preview_span preview_block(struct preview_span src,
                                                 uint64_t track, int64_t ticks,
                                                 uint64_t relative)
{
    const struct preview_span none = {0};
    uint64_t id, size;
    if (!track || ticks < 0 || !preview_vint(&src, PREVIEW_ID, &id) || id != 0x1f43b675 ||
        !preview_vint(&src, PREVIEW_SIZE, &size))
        return none;
    if (size < src.size)
        src.size = (size_t)size;
    if (relative != UINT64_MAX && relative >= src.size)
        return none;

    int64_t base = -1;
    struct preview_span scan = src;
    while (scan.size) {
        struct preview_span body;
        if (!preview_element(&scan, &id, &body) || preview_boundary(id))
            break;
        if (id == 0xe7) {
            if (!body.size || body.size > 8)
                return none;
            uint64_t time = 0;
            for (size_t n = 0; n < body.size; ++n)
                time = (time << 8) | body.data[n];
            if (time > INT64_MAX)
                return none;
            base = (int64_t)time;
            break;
        }
    }
    if (base < 0)
        return none;
    const uint8_t *origin = src.data;
    while (src.size) {
        const uint8_t *position = src.data;
        struct preview_span body;
        if (!preview_element(&src, &id, &body) || preview_boundary(id))
            break;
        if (id != 0xa3 && id != 0xa0)
            continue;
        const uint8_t *block = position;
        if (id == 0xa0 && !preview_group(body, &body, &block))
            continue;
        if (relative != UINT64_MAX && position != origin + relative && block != origin + relative)
            continue;
        uint64_t number;
        if (!preview_vint(&body, PREVIEW_NUMBER, &number) || number != track || body.size <= 3)
            continue;
        int offset = (body.data[0] << 8) | body.data[1];
        if (offset >= 0x8000)
            offset -= 0x10000;
        const int flags = body.data[2];
        if (ticks - base != offset || (flags & 8) || (id == 0xa3 && !(flags & 0x80)))
            continue;
        return preview_first_frame((struct preview_span){body.data + 3, body.size - 3}, (flags >> 1) & 3);
    }
    return none;
}
