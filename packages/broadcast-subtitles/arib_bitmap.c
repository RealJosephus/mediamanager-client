// SPDX-License-Identifier: GPL-3.0-or-later
#include "arib_bitmap.h"

#include <stdlib.h>
#include <string.h>
#include <zlib.h>

static uint32_t be32(const uint8_t *p)
{
    return (uint32_t)p[0] << 24 | p[1] << 16 | p[2] << 8 | p[3];
}

static int predict(int left, int up, int previous)
{
    int p = left + up - previous;
    int a = abs(p - left), b = abs(p - up), c = abs(p - previous);
    return a <= b && a <= c ? left : b <= c ? up : previous;
}

static bool unpack(struct b24_bitmap *out, uint8_t *raw, size_t size, int bits, bool interlace)
{
    // One filter byte precedes each non-empty scanline in each Adam7 pass.
    static const int passes[][4] = {
        {0, 0, 8, 8}, {4, 0, 8, 8}, {0, 4, 4, 8}, {2, 0, 4, 4},
        {0, 2, 2, 4}, {1, 0, 2, 2}, {0, 1, 1, 2}, {0, 0, 1, 1}
    };
    for (int pass = interlace ? 0 : 7; pass <= (interlace ? 6 : 7); pass++) {
        const int *s = passes[pass];
        if (s[0] >= out->width)
            continue;
        int count = (out->width - s[0] + s[2] - 1) / s[2];
        int bytes = (count * bits + 7) / 8;
        uint8_t *prior = NULL;
        for (int y = s[1]; y < out->height; y += s[3]) {
            if (size < (size_t)bytes + 1)
                return false;
            int filter = *raw++;
            for (int i = 0; i < bytes; i++) {
                int left = i ? raw[i - 1] : 0;
                int up = prior ? prior[i] : 0;
                switch (filter) {
                case 0: break;
                case 1: raw[i] += left; break;
                case 2: raw[i] += up; break;
                case 3: raw[i] += (left + up) / 2; break;
                case 4: raw[i] += predict(left, up, prior && i ? prior[i - 1] : 0); break;
                default: return false;
                }
            }
            for (int x = s[0], k = 0; x < out->width; x += s[2], k += bits) {
                uint8_t index = raw[k / 8] >> (8 - bits - k % 8) & ((1 << bits) - 1);
                if (index >= 128)
                    return false;
                out->pixels[y * out->width + x] = index;
            }
            prior = raw;
            raw += bytes;
            size -= bytes + 1;
        }
    }
    return !size;
}

bool mm_b24_bitmap(struct b24_bitmap *out, const uint8_t *data, size_t n, size_t budget)
{
    if (n < 5 || n > 1024 * 1024 || n < (size_t)data[4] + 5 + 33)
        return false;
    *out = (struct b24_bitmap){
        .x = (int16_t)(data[0] << 8 | data[1]), .y = (int16_t)(data[2] << 8 | data[3]),
    };
    for (int i = 0; i < data[4]; i++) {
        if (data[i + 5] > 127)
            return false;
        out->flash[data[i + 5]] = true;
    }
    size_t off = 5 + data[4];
    const uint8_t *p = data + off;
    if (memcmp(p, "\x89PNG\r\n\x1a\n", 8) || be32(p + 8) != 13 ||
        memcmp(p + 12, "IHDR", 4) || crc32(0, p + 12, 17) != be32(p + 29))
        return false;
    uint32_t w = be32(p + 16), h = be32(p + 20);
    int bits = p[24], interlace = p[28];
    if (!w || !h || w > 1920 || h > 1080 || w * h > budget ||
        (bits != 1 && bits != 2 && bits != 4 && bits != 8) ||
        p[25] != 3 || p[26] || p[27] || interlace > 1)
        return false;
    out->width = w;
    out->height = h;
    uint8_t *compressed = malloc(n), *raw = NULL;
    if (!compressed)
        return false;
    size_t used = 0;
    bool end = false, ok = false;
    for (off += 33; n - off >= 12;) {
        const uint8_t *chunk = data + off + 4;
        size_t bytes = be32(data + off);
        if (bytes > n - off - 12 || crc32(0, chunk, 4 + bytes) != be32(chunk + 4 + bytes))
            goto done;
        off += 12 + bytes;
        if (!memcmp(chunk, "IDAT", 4)) {
            memcpy(compressed + used, chunk + 4, bytes);
            used += bytes;
        } else if (!memcmp(chunk, "IEND", 4)) {
            end = !bytes && off == n;
            break;
        } else if (!(chunk[0] & 32) && memcmp(chunk, "PLTE", 4)) {
            goto done;
        }
    }
    if (!used || !end)
        goto done;
    // The total number of pixels is invariant across all seven passes.
    uLongf capacity = w * h + 7 * h;
    raw = malloc(capacity);
    out->pixels = malloc(w * h);
    if (!raw || !out->pixels)
        goto done;
    z_stream stream = { .next_in = compressed, .avail_in = used,
                        .next_out = raw, .avail_out = capacity };
    if (inflateInit(&stream) != Z_OK)
        goto done;
    ok = inflate(&stream, Z_FINISH) == Z_STREAM_END && !stream.avail_in &&
         unpack(out, raw, stream.total_out, bits, interlace);
    inflateEnd(&stream);
done:
    if (!ok) {
        free(out->pixels);
        out->pixels = NULL;
    }
    free(raw);
    free(compressed);
    return ok;
}
