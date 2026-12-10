#pragma once

#include <libplacebo/renderer.h>
#include "mask-config.h"

struct mm_mask_gpu;
bool mm_mask_supported(pl_gpu gpu);
struct mm_mask_gpu *mm_mask_open(pl_gpu gpu, pl_log log, const struct mm_mask_config *config);
void mm_mask_close(struct mm_mask_gpu **mask);
void mm_mask_reset(struct mm_mask_gpu *mask);

// Called exclusively on the VO thread. The source retains its ordinary decoder acquire/release callbacks.
// The returned R8 confidence texture is borrowed until the next sample, reset or teardown.
pl_tex mm_mask_sample(struct mm_mask_gpu *mask, const struct pl_frame *source, double pts,
                      int guide_w, int guide_h);

// Composite a glyph from the host's coverage atlas into a premultiplied RGBA comment layer.
// src and dst are in pixels, picture is the on-screen video rectangle (excluding bars).
bool mm_mask_glyph(struct mm_mask_gpu *mask, pl_tex layer, pl_tex atlas, pl_rect2d src, pl_rect2d dst,
                   pl_rect2d picture, const float rgba[4], double pts, bool still);
