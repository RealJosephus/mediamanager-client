// SPDX-License-Identifier: GPL-3.0-or-later
#pragma once

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

// The transport takes access units, independent of software/hardware decoder
// selection. A physical stream owns one reorder buffer and DTVCC assembler.
enum mm_cc_format {
    MM_CC_UNKNOWN,
    MM_CC_H264,
    MM_CC_HEVC,
    MM_CC_VVC,
    MM_CC_MPEG2,
    MM_CC_AV1,
    MM_CC_TRIPLES,
    MM_CC_QUICKTIME,
    MM_CC_CDP,
};

enum { MM_CC_DIGITAL = 4, MM_CC_COUNT = MM_CC_DIGITAL + 64 };

struct mm_cc_receiver;
// 1..4 = CC1..4, 5..67 = SERVICE1..63. A zero length announces the track.
// Subsequent messages contain pairs from the corresponding field (analog)
// or complete service blocks, without transport headers (digital).
typedef void (*mm_cc_output)(void *opaque, int service, double pts,
                             const uint8_t *data, size_t length);
struct mm_cc_receiver *mm_cc_open(void *opaque, mm_cc_output output);
void mm_cc_declare(struct mm_cc_receiver *cc, int service);
void mm_cc_push(struct mm_cc_receiver *cc, enum mm_cc_format format, int length_size,
                double pts, double dts, const uint8_t *data, size_t size);
void mm_cc_flush(struct mm_cc_receiver *cc);
void mm_cc_reset(struct mm_cc_receiver *cc);
void mm_cc_close(struct mm_cc_receiver *cc);
