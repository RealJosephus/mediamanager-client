#pragma once

#include <stdint.h>

struct vo;
struct mm_subtitle_overlay;

struct mm_subtitle_overlay *mm_subtitle_overlay_create(struct vo *vo, int64_t java_surface);
void mm_subtitle_overlay_draw(struct mm_subtitle_overlay *overlay, struct vo *vo, double pts);
void mm_subtitle_overlay_destroy(struct mm_subtitle_overlay *overlay);
