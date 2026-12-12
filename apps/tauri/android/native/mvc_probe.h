// SPDX-License-Identifier: GPL-3.0-or-later
#pragma once
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

// Check the MVC extension of a coded slice, including the view id and
// reserved_one_bit. Neither SVC, an ordinary AVC prefix nor a title is proof.
static inline bool mm_mvc_slice(const uint8_t *nal, size_t size)
{
    return size >= 5 && (nal[0] & 0x9f) == 20 && !(nal[1] & 0x80) &&
           (nal[2] || (nal[3] & 0xc0)) && (nal[3] & 1);
}

static inline bool mm_mvc_packet(const uint8_t *config, int config_size, const uint8_t *data, size_t size)
{
    if (!data || size < 6)
        return false;
    if (config && config_size >= 5 && config[0] == 1) {
        const unsigned prefix = 1 + (config[4] & 3);
        while (size >= prefix) {
            uint32_t length = 0;
            for (unsigned i = 0; i < prefix; i++)
                length = (length << 8) | data[i];
            data += prefix;
            size -= prefix;
            if (length > size)
                return false;
            if (mm_mvc_slice(data, length))
                return true;
            data += length;
            size -= length;
        }
    } else {
        for (size_t i = 0; i + 8 <= size; i++) {
            if (!data[i] && !data[i + 1] && data[i + 2] == 1 && mm_mvc_slice(data + i + 3, size - i - 3))
                return true;
        }
    }
    return false;
}
