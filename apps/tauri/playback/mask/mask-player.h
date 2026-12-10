#pragma once

#include "mask-config.h"

struct MPContext;
bool mm_mask_available(struct MPContext *mpctx);
bool mm_mask_update(struct MPContext *mpctx, int operation, struct mm_mask_config *config);
void mm_mask_playback_restart(struct MPContext *mpctx);
void mm_mask_render_failed(struct MPContext *mpctx);
