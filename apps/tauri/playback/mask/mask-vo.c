#include <math.h>
#include "mask-vo.h"

#include "common/common.h"
#include "options/m_config.h"
#include "options/options.h"
#include "sub/ass_mp.h"
#include "sub/osd.h"
#include "sub/packer.h"
#include "video/mp_image.h"
#include "video/out/vo.h"

struct mm_comment_layer {
    pl_gpu gpu;
    struct mm_mask_gpu *mask;
    ASS_Library *library;
    ASS_Renderer *renderer;
    ASS_Track *track;
    struct mp_sub_packer *packer;
    pl_tex glyphs, layer;
    struct pl_overlay_part part;
    struct pl_overlay *overlays;
    bool scene_changed;
    bool require_hw_surface;
};

struct mm_comment_layer *mm_comments_open(struct vo *vo, pl_gpu gpu, pl_log log,
                                          const struct mm_mask_config *config)
{
    struct mm_comment_layer *c = talloc_zero(NULL, struct mm_comment_layer);
    c->gpu = gpu;
    c->require_hw_surface = config->require_hw_surface;
    c->mask = mm_mask_open(gpu, log, config);
    if (!c->mask)
        goto fail;
    struct mp_osd_render_opts *opts = mp_get_config_group(c, vo->global, &mp_osd_render_sub_opts);
    c->library = mp_ass_init(vo->global, opts->osd_style, vo->log);
    if (!c->library)
        goto fail;
    c->renderer = ass_renderer_init(c->library);
    if (!c->renderer)
        goto fail;
    mp_ass_configure_fonts(c->renderer, opts->osd_style, vo->global, vo->log);
    c->packer = mp_sub_packer_alloc(c);
    return c;
fail:
    mm_comments_close(&c);
    return NULL;
}

void mm_comments_close(struct mm_comment_layer **layer)
{
    struct mm_comment_layer *c = *layer;
    if (!c)
        return;
    if (c->track)
        ass_free_track(c->track);
    if (c->renderer)
        ass_renderer_done(c->renderer);
    if (c->library)
        ass_library_done(c->library);
    pl_tex_destroy(c->gpu, &c->glyphs);
    pl_tex_destroy(c->gpu, &c->layer);
    mm_mask_close(&c->mask);
    talloc_free(c);
    *layer = NULL;
}

void mm_comments_reset(struct mm_comment_layer *c)
{
    if (c)
        mm_mask_reset(c->mask);
}

bool mm_comments_scene(struct mm_comment_layer *c, char *script)
{
    if (!c || !script || strlen(script) > 1024 * 1024)
        return false;
    ASS_Track *next = ass_read_memory(c->library, script, strlen(script), NULL);
    if (!next)
        return false;
    if (c->track)
        ass_free_track(c->track);
    c->track = next;
    c->scene_changed = true;
    return true;
}

bool mm_comments_draw(struct mm_comment_layer *c, const struct pl_frame *frame, double pts,
                      pl_rect2d picture, int w, int h, bool still, struct pl_frame *target)
{
    if (!c->track || !frame || !isfinite(pts) || w < 1 || h < 1)
        return true;
    // A hardware stream must still be a mapped decoder surface after a format or decoder change.
    const struct mp_image *mpi = frame->user_data;
    if ((c->require_hw_surface || mpi->hardware_decoded) && !frame->acquire)
        return false;
    int changed = 0;
    ass_set_frame_size(c->renderer, w, h);
    ASS_Image *glyphs = ass_render_frame(c->renderer, c->track, llrint(pts * 1000), &changed);
    if (!glyphs) {
        c->scene_changed = true;
        return true;
    }
    struct sub_bitmaps bits;
    bool upload = changed || c->scene_changed;
    mp_sub_packer_pack_ass(c->packer, &glyphs, 1, upload, false, SUBBITMAP_LIBASS, &bits);
    if (!bits.num_parts)
        return true;
    if (!c->glyphs || c->glyphs->params.w != bits.packed_w || c->glyphs->params.h != bits.packed_h) {
        if (!pl_tex_recreate(c->gpu, &c->glyphs, pl_tex_params(
                .w = bits.packed_w, .h = bits.packed_h, .format = pl_find_named_fmt(c->gpu, "r8"),
                .sampleable = true, .host_writable = true)))
            return false;
        upload = true;
    }
    if (upload && !pl_tex_upload(c->gpu, pl_tex_transfer_params(
            .tex = c->glyphs, .ptr = bits.packed->planes[0], .row_pitch = bits.packed->stride[0])))
        return false;
    c->scene_changed = false;
    if (!c->layer || c->layer->params.w != w || c->layer->params.h != h) {
        if (!pl_tex_recreate(c->gpu, &c->layer, pl_tex_params(
                .w = w, .h = h, .format = pl_find_named_fmt(c->gpu, "rgba8"),
                .sampleable = true, .renderable = true, .blit_dst = true)))
            return false;
    }
    if (!mm_mask_sample(c->mask, frame, pts, abs(pl_rect_w(picture)), abs(pl_rect_h(picture))))
        return false;
    pl_tex_clear(c->gpu, c->layer, (float[4]){0});
    for (int i = 0; i < bits.num_parts; i++) {
        const struct sub_bitmap *b = &bits.parts[i];
        pl_rect2d src = {b->src_x, b->src_y, b->src_x + b->w, b->src_y + b->h};
        pl_rect2d dst = {b->x, b->y, b->x + b->w, b->y + b->h};
        uint32_t color = b->libass.color;
        float rgba[] = {(color >> 24) / 255.f, ((color >> 16) & 255) / 255.f,
                        ((color >> 8) & 255) / 255.f, (255 - (color & 255)) / 255.f};
        if (!mm_mask_glyph(c->mask, c->layer, c->glyphs, src, dst, picture, rgba, pts, still))
            return false;
    }
    // Insert the comment plane below existing target overlays. Its alpha operation never sees subtitles or video.
    pl_rect2df bounds = {0, 0, w, h};
    c->part = (struct pl_overlay_part){.src = bounds, .dst = bounds};
    MP_TARRAY_GROW(c, c->overlays, target->num_overlays + 1);
    c->overlays[0] = (struct pl_overlay){
        .tex = c->layer, .parts = &c->part, .num_parts = 1, .mode = PL_OVERLAY_NORMAL,
        .color = pl_color_space_srgb, .repr = pl_color_repr_rgb, .coords = PL_OVERLAY_COORDS_DST_FRAME,
    };
    c->overlays[0].repr.alpha = PL_ALPHA_PREMULTIPLIED;
    if (target->num_overlays)
        memcpy(c->overlays + 1, target->overlays, target->num_overlays * sizeof(*c->overlays));
    target->overlays = c->overlays;
    target->num_overlays++;
    return true;
}
