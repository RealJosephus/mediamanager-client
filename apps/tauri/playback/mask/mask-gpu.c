#include "mask-gpu.h"

#include <libplacebo/shaders/custom.h>
#include <math.h>
#include <stdlib.h>
#include <string.h>

struct mm_mask_gpu {
    pl_gpu gpu;
    pl_dispatch dp;
    pl_renderer rr;
    const struct pl_hook *graph;
    struct mm_mask_config config;
    pl_tex guide, rgb[2], confidence[2], cut;
    int index;
    bool history;
    double previous_pts, pts, next_pts;
};

static pl_fmt unorm(pl_gpu gpu, int channels)
{
    return pl_find_fmt(gpu, PL_FMT_UNORM, channels, 8, 8,
                       PL_FMT_CAP_RENDERABLE | PL_FMT_CAP_SAMPLEABLE | PL_FMT_CAP_LINEAR);
}

bool mm_mask_supported(pl_gpu gpu)
{
    if (!gpu || gpu->glsl.version < (gpu->glsl.gles ? 300 : 130))
        return false;
    pl_fmt rgba = pl_find_named_fmt(gpu, "rgba8"), r8 = pl_find_named_fmt(gpu, "r8");
    pl_fmt weights = pl_find_named_fmt(gpu, "rgba32f");
    enum pl_fmt_caps caps = PL_FMT_CAP_RENDERABLE | PL_FMT_CAP_LINEAR;
    enum pl_fmt_caps overlay = caps | PL_FMT_CAP_BLENDABLE | PL_FMT_CAP_BLITTABLE;
    return rgba && (rgba->caps & overlay) == overlay && r8 && (r8->caps & caps) == caps &&
           weights && (weights->caps & PL_FMT_CAP_SAMPLEABLE) &&
           pl_find_fmt(gpu, PL_FMT_FLOAT, 4, 16, 0,
                       PL_FMT_CAP_RENDERABLE | PL_FMT_CAP_SAMPLEABLE | PL_FMT_CAP_LINEAR);
}

static bool texture(struct mm_mask_gpu *m, pl_tex *tex, int w, int h, int channels)
{
    if (*tex && (*tex)->params.w == w && (*tex)->params.h == h)
        return true;
    return pl_tex_recreate(m->gpu, tex, pl_tex_params(
        .w = w, .h = h, .format = unorm(m->gpu, channels), .sampleable = true, .renderable = true));
}

struct mm_mask_gpu *mm_mask_open(pl_gpu gpu, pl_log log, const struct mm_mask_config *c)
{
    if (!mm_mask_supported(gpu) || !c || !c->graph || c->width < 1 || c->width > 512 ||
        c->height < 1 || c->height > 512 || c->output_width < 1 || c->output_width > 512 ||
        c->output_height < 1 || c->output_height > 512 || !(c->hz >= 1 && c->hz <= 30) ||
        !(c->threshold >= 0 && c->threshold <= 1) || !(c->feather >= 0 && c->feather <= 8) ||
        !(c->temporal >= 0 && c->temporal <= 1))
        return NULL;
    struct mm_mask_gpu *m = calloc(1, sizeof(*m));
    if (!m)
        return NULL;
    m->config = *c;
    m->config.graph = NULL;
    m->gpu = gpu;
    m->graph = pl_mpv_user_shader_parse(gpu, c->graph, strlen(c->graph));
    m->dp = pl_dispatch_create(log, gpu);
    m->rr = pl_renderer_create(log, gpu);
    if (!m->graph || !m->dp || !m->rr)
        goto fail;
    if (m->graph->num_parameters) {
        const struct pl_hook_par *p = m->graph->parameters;
        if (m->graph->num_parameters != 1 || strcmp(p->name, "fgChannel") ||
            p->type != PL_VAR_SINT || c->channel < 0 || c->channel > p->maximum.i)
            goto fail;
        p->data->i = c->channel;
    } else if (c->channel) {
        goto fail;
    }
    for (int i = 0; i < 2; i++) {
        if (!texture(m, &m->rgb[i], c->width, c->height, 4) ||
            !texture(m, &m->confidence[i], c->output_width, c->output_height, 1))
            goto fail;
    }
    if (!texture(m, &m->cut, 1, 1, 1))
        goto fail;
    mm_mask_reset(m);
    return m;
fail:
    mm_mask_close(&m);
    return NULL;
}

void mm_mask_close(struct mm_mask_gpu **mask)
{
    struct mm_mask_gpu *m = *mask;
    if (!m)
        return;
    pl_mpv_user_shader_destroy(&m->graph);
    pl_renderer_destroy(&m->rr);
    pl_dispatch_destroy(&m->dp);
    for (int i = 0; i < 2; i++) {
        pl_tex_destroy(m->gpu, &m->confidence[i]);
        pl_tex_destroy(m->gpu, &m->rgb[i]);
    }
    pl_tex_destroy(m->gpu, &m->guide);
    pl_tex_destroy(m->gpu, &m->cut);
    free(m);
    *mask = NULL;
}

void mm_mask_reset(struct mm_mask_gpu *m)
{
    if (m) {
        m->pts = m->previous_pts = m->next_pts = NAN;
        m->history = false;
    }
}

static struct pl_frame rgb_frame(pl_tex tex, int components)
{
    return (struct pl_frame) {
        .repr = pl_color_repr_rgb, .color = pl_color_space_srgb, .num_planes = 1,
        .planes[0] = {.texture = tex, .components = components, .component_mapping = {0, 1, 2, 3}},
    };
}

static struct pl_shader_desc sampler(const char *name, pl_tex tex)
{
    return (struct pl_shader_desc) {
        .desc = {.name = name, .type = PL_DESC_SAMPLED_TEX},
        .binding = {.object = tex, .sample_mode = PL_TEX_SAMPLE_LINEAR, .address_mode = PL_TEX_ADDRESS_CLAMP},
    };
}

static bool draw(struct mm_mask_gpu *m, pl_tex target, pl_rect2d rect, const char *description,
                 const char *body, struct pl_shader_desc *textures, int count,
                 struct pl_shader_var *vars, int num_vars, const struct pl_blend_params *blend)
{
    pl_shader sh = pl_dispatch_begin(m->dp);
    if (!pl_shader_custom(sh, &(struct pl_custom_shader) {
        .description = description, .body = body, .output = PL_SHADER_SIG_COLOR,
        .descriptors = textures, .num_descriptors = count, .variables = vars, .num_variables = num_vars,
    })) {
        pl_dispatch_abort(m->dp, &sh);
        return false;
    }
    return pl_dispatch_finish(m->dp, pl_dispatch_params(
        .shader = &sh, .target = target, .rect = rect, .blend_params = blend));
}

pl_tex mm_mask_sample(struct mm_mask_gpu *m, const struct pl_frame *source, double pts,
                      int guide_w, int guide_h)
{
    if (!m || !isfinite(pts) || !source || guide_w < 1 || guide_h < 1)
        return NULL;
    double age = pts - m->pts, period = 1.0 / m->config.hz;
    if (age >= 0 && pts + 1e-6 < m->next_pts &&
        m->guide && m->guide->params.w == guide_w && m->guide->params.h == guide_h)
        return m->confidence[m->index];
    m->history = age >= 0 && age <= 3 * period &&
                 m->guide && m->guide->params.w == guide_w && m->guide->params.h == guide_h;
    if (!texture(m, &m->guide, guide_w, guide_h, 4))
        return NULL;

    int next = m->index ^ 1;
    struct pl_frame clean = *source, guide = rgb_frame(m->guide, 4),
                    rgb = rgb_frame(m->rgb[next], 4), mask = rgb_frame(m->confidence[next], 1);
    clean.overlays = NULL;
    clean.num_overlays = 0;
    struct pl_render_params params = pl_render_fast_params;
    if (!pl_render_image(m->rr, &clean, &guide, &params) || !pl_render_image(m->rr, &guide, &rgb, &params))
        return NULL;
    params.hooks = &m->graph;
    params.num_hooks = 1;
    if (!pl_render_image(m->rr, &rgb, &mask, &params) || pl_renderer_get_errors(m->rr).errors)
        return NULL;
    if (m->history) {
        struct pl_shader_desc textures[] = {sampler("before", m->rgb[m->index]), sampler("after", m->rgb[next])};
        if (!draw(m, m->cut, (pl_rect2d){0}, "Foreground scene change",
            "float delta = 0.0; for (int y=0; y<9; y++) for (int x=0; x<16; x++) {"
            " vec2 uv = (vec2(x,y)+0.5)/vec2(16,9);"
            " delta += dot(abs(textureLod(before,uv,0.0).rgb-textureLod(after,uv,0.0).rgb),vec3(1./3.)); }"
            "color=vec4(step(0.15*144.0,delta));", textures, 2, NULL, 0, NULL))
            return NULL;
    }
    m->index = next;
    m->previous_pts = m->pts;
    m->pts = pts;
    // Keep the sampling clock independent of frame rate (e.g. 10 samples per 24 video frames).
    m->next_pts = m->history ? m->next_pts + (1 + floor((pts - m->next_pts + 1e-6) / period)) * period
                             : pts + period;
    return m->confidence[next];
}

bool mm_mask_glyph(struct mm_mask_gpu *m, pl_tex layer, pl_tex atlas, pl_rect2d src, pl_rect2d dst,
                   pl_rect2d picture, const float rgba[4], double pts, bool still)
{
    if (!m || !isfinite(m->pts) || !pl_rect_w(picture) || !pl_rect_h(picture))
        return false;
    int i = m->index;
    double blend = m->history && !still ? (pts - m->pts) / (m->pts - m->previous_pts) : 1;
    float tuning[] = {m->config.threshold, m->config.feather,
                      1 - m->config.temporal * (1 - fmin(1, fmax(0, blend))), m->history ? 1 : 0};
    float glyph[] = {src.x0 - dst.x0, src.y0 - dst.y0};
    float video[] = {picture.x0, picture.y0, pl_rect_w(picture), pl_rect_h(picture)};
    struct pl_shader_var vars[] = {
        {pl_var_vec2("origin"), glyph, true}, {pl_var_vec4("video"), video, true},
        {pl_var_vec4("ink"), rgba, true}, {pl_var_vec4("tuning"), tuning, true},
    };
    struct pl_shader_desc textures[] = {
        sampler("glyphs", atlas), sampler("currentMask", m->confidence[i]),
        sampler("previousMask", m->confidence[i ^ 1]),
        sampler("guide", m->guide), sampler("small", m->rgb[i]), sampler("scene", m->cut),
    };
    return draw(m, layer, dst, "Foreground-masked comment glyph",
        "vec2 xy=gl_FragCoord.xy, uv=(xy-video.xy)/video.zw;"
        "float coverage=texelFetch(glyphs,ivec2(xy+origin),0).r;"
        "if(all(greaterThanEqual(uv,vec2(0))) && all(lessThanEqual(uv,vec2(1)))) {"
        " vec3 ref=textureLod(guide,uv,0.0).rgb;"
        " float a=tuning.z; if(tuning.w>0.5) a=max(a,texelFetch(scene,ivec2(0),0).r);"
        " vec2 stepUV=tuning.y/vec2(textureSize(currentMask,0)); float sum=0.0, total=0.0;"
        " for(int y=-1;y<=1;y++) for(int x=-1;x<=1;x++){"
        " vec2 at=uv+vec2(x,y)*stepUV; vec3 diff=textureLod(small,at,0.0).rgb-ref;"
        " float k=float((2-abs(x))*(2-abs(y)))/(1.0+32.0*dot(diff,diff));"
        " vec2 limits=vec2(tuning.x-0.02,tuning.x+0.02);"
        " float cur=smoothstep(limits.x,limits.y,textureLod(currentMask,at,0.0).r);"
        " float prev=tuning.w>0.5?smoothstep(limits.x,limits.y,textureLod(previousMask,at,0.0).r):cur;"
        " sum+=k*mix(prev,cur,a); total+=k; } coverage*=1.0-sum/total; }"
        "color=vec4(ink.rgb,ink.a*coverage);",
        textures, 6, vars, 4, &pl_alpha_overlay);
}
