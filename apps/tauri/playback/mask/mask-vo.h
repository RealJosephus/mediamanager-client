#pragma once
#include "mask-gpu.h"

struct vo;
struct mm_comment_layer;
struct mm_comment_layer *mm_comments_open(struct vo *vo, pl_gpu gpu, pl_log log,
                                          const struct mm_mask_config *config);
void mm_comments_close(struct mm_comment_layer **layer);
void mm_comments_reset(struct mm_comment_layer *layer);
bool mm_comments_scene(struct mm_comment_layer *layer, char *script);
bool mm_comments_draw(struct mm_comment_layer *layer, const struct pl_frame *frame, double pts,
                      pl_rect2d picture, int width, int height, bool still, struct pl_frame *target);
