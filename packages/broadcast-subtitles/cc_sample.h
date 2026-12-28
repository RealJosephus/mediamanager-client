// SPDX-License-Identifier: GPL-3.0-or-later
#pragma once

#include "cc_transport.h"

enum { MM_CC_BYTES = 65535 };
size_t mm_cc_extract(enum mm_cc_format format, int length_size,
                     const uint8_t *data, size_t size, uint8_t *triples);
