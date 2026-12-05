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
    bool visible;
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

static bool publish(struct mm_subtitle_overlay *overlay, struct mp_image *image, struct mp_rect dirty)
{
    ARect area = {dirty.x0, dirty.y0, dirty.x1, dirty.y1};
    ANativeWindow_Buffer buffer;
    if (ANativeWindow_lock(overlay->window, &buffer, &area) < 0)
        return false;
    bool fits = buffer.format == WINDOW_FORMAT_RGBA_8888 && buffer.width == overlay->width
                && buffer.height == overlay->height;
    if (fits) {
        // The window can expand the requested dirty region when it reuses an older buffer.
        for (int y = area.top; y < area.bottom; y++) {
            uint8_t *dst = (uint8_t *)buffer.bits + 4 * (y * buffer.stride + area.left);
            if (!image) {
                memset(dst, 0, (area.right - area.left) * 4);
                continue;
            }
            const uint8_t *src = image->planes[0] + y * image->stride[0] + 4 * area.left;
            for (int x = area.left; x < area.right; x++, src += 4, dst += 4) {
                dst[0] = src[2];
                dst[1] = src[1];
                dst[2] = src[0];
                dst[3] = src[3];
            }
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
    if (list->change_id != overlay->published) {
        if (!list->num_items) {
            if (!overlay->visible || publish(overlay, NULL, full)) {
                overlay->visible = false;
                overlay->published = list->change_id;
            }
        } else {
            struct mp_rect active, modified;
            int active_count, modified_count;
            struct mp_image *image = mp_draw_sub_overlay(overlay->cache, list, &active, 1, &active_count,
                                                         &modified, 1, &modified_count);
            if (image && image->w == w && image->h == h &&
                publish(overlay, image, overlay->visible && modified_count ? modified : full)) {
                overlay->visible = active_count > 0;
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
        publish(overlay, NULL, (struct mp_rect){0, 0, overlay->width, overlay->height});
    ANativeWindow_release(overlay->window);
    talloc_free(overlay);
}
