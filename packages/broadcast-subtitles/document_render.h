// SPDX-License-Identifier: GPL-3.0-or-later
#pragma once

#include "caption_paint.h"
#include "document.h"

// Render in document coordinates, scale once to a bounded raster and crop
// only after all authored layers have been alpha composited.
bool mm_document_render(struct mm_painter *p, const struct mm_document *d,
                        const struct mm_doc_frame *frame, int64_t at,
                        struct mm_layer *out, int *width, int *height);
