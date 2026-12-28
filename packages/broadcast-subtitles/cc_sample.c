// SPDX-License-Identifier: GPL-3.0-or-later
#include "cc_sample.h"

#include <stdlib.h>
#include <string.h>

struct output {
    uint8_t *data;
    size_t count;
};

static uint32_t be32(const uint8_t *p)
{
    return (uint32_t)p[0] << 24 | p[1] << 16 | p[2] << 8 | p[3];
}

static void triples(struct output *out, const uint8_t *p, size_t len)
{
    if (len % 3 || len > MM_CC_BYTES - out->count)
        return;
    for (size_t i = 0; i < len; i += 3) {
        // Preserve invalid flags and padding. They end pending DTVCC
        // assemblies or terminate repeated line-21 control pairs.
        out->data[out->count++] = p[i] | 0xf8;
        out->data[out->count++] = p[i + 1];
        out->data[out->count++] = p[i + 2];
    }
}

static void atsc(struct output *out, const uint8_t *p, size_t len)
{
    if (len < 3 || !(p[0] & 64))
        return;
    size_t count = (p[0] & 31) * 3;
    if (count + 2 >= len || p[count + 2] != 255)
        return;
    for (size_t i = 2; i < count + 2; i += 3)
        if ((p[i] & 0xf8) != 0xf8)
            return;
    triples(out, p + 2, count);
}

static void registered(struct output *out, const uint8_t *p, size_t len)
{
    if (len < 5 || p[0] != 0xb5 || p[1] != 0)
        return;
    if (p[2] == 0x31 && len >= 8 && !memcmp(p + 3, "GA94\x03", 5))
        atsc(out, p + 8, len - 8);
    else if (p[2] == 0x2f && p[3] == 3 && p[4] <= len - 5)
        atsc(out, p + 5, p[4]); // DirecTV
}

static void sei(struct output *out, const uint8_t *p, size_t len)
{
    if (len > 1024 * 1024)
        return;
    uint8_t *copy = NULL;
    if (memchr(p, 3, len)) {
        copy = malloc(len);
        if (!copy)
            return;
        size_t n = 0;
        for (size_t i = 0; i < len; i++) {
            if (i >= 2 && !p[i - 2] && !p[i - 1] && p[i] == 3 &&
                i + 1 < len && p[i + 1] <= 3)
                continue;
            copy[n++] = p[i];
        }
        p = copy;
        len = n;
    }
    for (size_t i = 0; i + 2 <= len;) {
        size_t type = 0, size = 0;
        while (i < len && p[i] == 255) {
            type += 255;
            i++;
        }
        if (i == len)
            break;
        type += p[i++];
        while (i < len && p[i] == 255) {
            size += 255;
            i++;
        }
        if (i == len)
            break;
        size += p[i++];
        if (size > len - i)
            break;
        if (type == 4)
            registered(out, p + i, size);
        i += size;
    }
    free(copy);
}

static void unit(struct output *out, enum mm_cc_format format, const uint8_t *p, size_t len)
{
    if (!len)
        return;
    if (format == MM_CC_MPEG2) {
        if (len > 6 && p[0] == 0xb2 && !memcmp(p + 1, "GA94\x03", 5))
            atsc(out, p + 6, len - 6);
    } else if (format == MM_CC_H264) {
        if ((p[0] & 0x9f) == 6)
            sei(out, p + 1, len - 1);
    } else if (len > 2 && !(p[0] & 128) && (p[1] & 7)) {
        unsigned type = format == MM_CC_HEVC ? p[0] >> 1 : p[1] >> 3;
        if (format == MM_CC_HEVC ? type == 39 || type == 40 : type == 23 || type == 24)
            sei(out, p + 2, len - 2);
    }
}

static void nals(struct output *out, enum mm_cc_format format, int width, const uint8_t *p, size_t len)
{
    // Do not turn start-code-looking bytes in length-delimited VCL into SEI.
    if (width > 0 && width <= 4) {
        while (len >= (size_t)width) {
            size_t size = 0;
            for (int i = 0; i < width; i++)
                size = size * 256 + p[i];
            p += width;
            len -= width;
            if (!size || size > len)
                break;
            unit(out, format, p, size);
            p += size;
            len -= size;
        }
    } else if (!width && len >= 3) {
        const uint8_t *start = NULL, *end = p + len;
        for (const uint8_t *i = p + 2; i < end;) {
            i = memchr(i, 1, end - i);
            if (!i)
                break;
            if (!i[-1] && !i[-2]) {
                if (start && start < i - 2)
                    unit(out, format, start, i - 2 - start);
                start = i + 1;
            }
            i++;
        }
        if (start)
            unit(out, format, start, end - start);
    }
}

static bool leb(const uint8_t *p, size_t len, size_t *at, size_t *result)
{
    uint64_t value = 0;
    for (int shift = 0; *at < len && shift < 56; shift += 7) {
        uint8_t byte = p[(*at)++];
        value |= (uint64_t)(byte & 127) << shift;
        if (!(byte & 128)) {
            if (value > SIZE_MAX)
                return false;
            *result = value;
            return true;
        }
    }
    return false;
}

static void av1(struct output *out, const uint8_t *p, size_t len)
{
    for (size_t i = 0; i < len;) {
        uint8_t header = p[i++];
        if (header & 0x81)
            return;
        if (header & 4) {
            if (i == len)
                return;
            i++;
        }
        size_t size = len - i;
        if ((header & 2) && !leb(p, len, &i, &size))
            return;
        if (size > len - i)
            return;
        size_t end = i + size, type;
        if (header >> 3 == 5 && leb(p, end, &i, &type) && type == 4)
            registered(out, p + i, end - i);
        i = end;
    }
}

static void cdp(struct output *out, const uint8_t *p, size_t len)
{
    if (len < 13 || p[0] != 0x96 || p[1] != 0x69 || p[2] != len || !(p[4] & 64))
        return;
    size_t footer = len - 4, offset = p[4] & 128 ? 12 : 7;
    if (p[footer] != 0x74 || p[footer + 1] != p[5] || p[footer + 2] != p[6] ||
        offset + 2 > footer || p[offset] != 0x72 || (p[offset + 1] & 224) != 224)
        return;
    unsigned sum = 0;
    for (size_t i = 0; i < len; i++)
        sum += p[i];
    size_t count = (p[offset + 1] & 31) * 3;
    if (!(sum & 255) && offset + 2 + count <= footer)
        triples(out, p + offset + 2, count);
}

static void quicktime(struct output *out, const uint8_t *p, size_t len)
{
    while (len >= 8) {
        size_t size = be32(p);
        if (!size)
            size = len;
        if (size < 8 || size > len)
            return;
        bool first = !memcmp(p + 4, "cdat", 4);
        if (first || !memcmp(p + 4, "cdt2", 4)) {
            if (!(size & 1) && (size - 8) / 2 <= (MM_CC_BYTES - out->count) / 3) {
                for (size_t i = 8; i < size; i += 2) {
                    out->data[out->count++] = first ? 0xfc : 0xfd;
                    out->data[out->count++] = p[i];
                    out->data[out->count++] = p[i + 1];
                }
            }
        } else if (!memcmp(p + 4, "ccdp", 4)) {
            cdp(out, p + 8, size - 8);
        }
        p += size;
        len -= size;
    }
}

size_t mm_cc_extract(enum mm_cc_format format, int width,
                     const uint8_t *p, size_t size, uint8_t *dst)
{
    struct output out = { .data = dst };
    if (!p || !dst || !size)
        return 0;
    switch (format) {
    case MM_CC_QUICKTIME: quicktime(&out, p, size); break;
    case MM_CC_CDP: cdp(&out, p, size); break;
    case MM_CC_TRIPLES: triples(&out, p, size); break;
    case MM_CC_AV1: av1(&out, p, size); break;
    case MM_CC_H264: case MM_CC_HEVC: case MM_CC_VVC: case MM_CC_MPEG2:
        nals(&out, format, width, p, size);
        break;
    default: break;
    }
    return out.count;
}
