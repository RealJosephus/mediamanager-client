#include "subtitle_overlay.h"
#include <android/native_window_jni.h>
#include <string.h>

#include "common/common.h"
#include "misc/jni.h"
#include "sub/draw_bmp.h"
#include "sub/osd.h"
#include "video/mp_image.h"
#include "video/out/vo.h"

struct mm_subtitle_overlay {
    ANativeWindow *window;
    struct mp_draw_sub_cache *cache;
    int width, height;
    int64_t published;
    bool visible, bar;
};

struct mm_subtitle_overlay *mm_subtitle_overlay_create(struct vo *vo, int64_t java_surface)
{
    JNIEnv *env = MP_JNI_GET_ENV(vo);
    if (!env)
        return NULL;
    ANativeWindow *window = ANativeWindow_fromSurface(env, (jobject)(intptr_t)java_surface);
    if (!window)
        return NULL;
    struct mm_subtitle_overlay *overlay = talloc_zero(vo, struct mm_subtitle_overlay);
    overlay->window = window;
    overlay->cache = mp_draw_sub_alloc(overlay, vo->global);
    return overlay;
}

static bool publish(struct mm_subtitle_overlay *overlay, struct mp_image *image, struct mp_rect dirty, bool bar)
{
    ARect area = {dirty.x0, dirty.y0, dirty.x1, dirty.y1};
    ANativeWindow_Buffer buffer;
    if (ANativeWindow_lock(overlay->window, &buffer, &area) < 0)
        return false;
    bool valid_buffer = buffer.bits != NULL && buffer.format == WINDOW_FORMAT_RGBA_8888
                        && buffer.width > 0 && buffer.height > 0 && buffer.stride >= buffer.width;
    bool fits = valid_buffer && buffer.width == overlay->width && buffer.height == overlay->height;
    if (fits) {
        // Clamp the compositor-adjusted dirty rect strictly inside the locked buffer bounds.
        int left = area.left < 0 ? 0 : area.left;
        int top = area.top < 0 ? 0 : area.top;
        int right = area.right > buffer.width ? buffer.width : area.right;
        int bottom = area.bottom > buffer.height ? buffer.height : area.bottom;
        if (left < right && top < bottom) {
            size_t span_bytes = (size_t)(right - left) * 4;
            size_t dst_stride = (size_t)buffer.stride;
            for (int y = top; y < bottom; y++) {
                size_t dst_offset = ((size_t)y * dst_stride + (size_t)left) * 4;
                uint8_t *dst = (uint8_t *)buffer.bits + dst_offset;
                // The independent OpenXR plane is shared by both eyes.
                // Premultiplied glyph RGB already represents ink over black.
                bool opaque = bar && y >= (int)((int64_t)buffer.height * 3 / 4);
                if (!image) {
                    memset(dst, 0, span_bytes);
                    if (opaque)
                        for (size_t n = 3; n < span_bytes; n += 4) dst[n] = 255;
                    continue;
                }
                const uint8_t *src = image->planes[0] + (ptrdiff_t)y * image->stride[0] + (size_t)left * 4;
                for (int x = left; x < right; x++, src += 4, dst += 4) {
                    dst[0] = src[2];
                    dst[1] = src[1];
                    dst[2] = src[0];
                    dst[3] = opaque ? 255 : src[3];
                }
            }
        }
    } else if (valid_buffer) {
        // Avoid posting uninitialized pixels if the window returned a transient mismatched geometry.
        size_t row_bytes = (size_t)buffer.width * 4;
        size_t dst_stride = (size_t)buffer.stride;
        for (int y = 0; y < buffer.height; y++) {
            memset((uint8_t *)buffer.bits + ((size_t)y * dst_stride) * 4, 0, row_bytes);
        }
    }
    return ANativeWindow_unlockAndPost(overlay->window) == 0 && fits;
}

void mm_subtitle_overlay_draw(struct mm_subtitle_overlay *overlay, struct vo *vo, double pts)
{
    if (!overlay || !vo->params)
        return;
    // A headset uses a separate, unpacked subtitle canvas even for packed stereo video.
    bool spatial = vo->opts->android_subtitle_size.w > 0 && vo->opts->android_subtitle_size.h > 0;
    const struct m_geometry *size = spatial ? &vo->opts->android_subtitle_size : &vo->opts->android_surface_size;
    int w = size->w, h = size->h;
    if (w <= 0 || h <= 0)
        return;
    if (w != overlay->width || h != overlay->height) {
        if (ANativeWindow_setBuffersGeometry(overlay->window, w, h, WINDOW_FORMAT_RGBA_8888) < 0)
            return;
        overlay->width = w;
        overlay->height = h;
        if (!spatial) {
            vo->dwidth = w;
            vo->dheight = h;
        }
        overlay->published = 0;
    }
    struct mp_rect src, dst, full = {0, 0, w, h};
    struct mp_osd_res res = {.w = w, .h = h, .display_par = 1};
    if (!spatial)
        vo_get_src_dst_rects(vo, &src, &dst, &res);
    struct sub_bitmap_list *list = osd_render(vo->osd, res, pts, OSD_DRAW_SUB_ONLY, mp_draw_sub_formats);
    bool bar = spatial && list->subtitle_bar;
    if (list->change_id != overlay->published || bar != overlay->bar) {
        if (!list->num_items) {
            if ((!overlay->visible && !bar) || publish(overlay, NULL, full, bar)) {
                overlay->visible = bar;
                overlay->bar = bar;
                overlay->published = list->change_id;
            }
        } else {
            struct mp_rect active, modified;
            int active_count, modified_count;
            struct mp_image *image = mp_draw_sub_overlay(overlay->cache, list, &active, 1, &active_count,
                                                         &modified, 1, &modified_count);
            if (image && image->w == w && image->h == h &&
                publish(overlay, image, overlay->visible && overlay->bar == bar && modified_count ? modified : full, bar)) {
                overlay->visible = bar || active_count > 0;
                overlay->bar = bar;
                overlay->published = list->change_id;
            }
        }
    }
    talloc_free(list);
}

void mm_subtitle_overlay_destroy(struct mm_subtitle_overlay *overlay)
{
    if (!overlay)
        return;
    if (overlay->visible)
        publish(overlay, NULL, (struct mp_rect){0, 0, overlay->width, overlay->height}, false);
    ANativeWindow_release(overlay->window);
    talloc_free(overlay);
}
