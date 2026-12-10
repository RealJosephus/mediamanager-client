#include "mask-player.h"

#include "common/common.h"
#include "common/playlist.h"
#include "demux/demux.h"
#include "filters/f_decoder_wrapper.h"
#include "options/m_config_frontend.h"
#include "options/m_property.h"
#include "options/options.h"
#include "player/command.h"
#include "player/core.h"
#include "video/img_format.h"
#include "video/out/vo.h"

// A copy-back decoder may also have an opaque GPU interop. Only switch on explicit selection,
// for a seekable entry. mpv's file-local option machinery reopens at the same playback position.
static const struct mask_import {
    const char *copy, *native;
    int format;
} imports[] = {
    {"mediacodec-copy", "mediacodec", IMGFMT_MEDIACODEC},
    {"d3d11va-copy", "d3d11va", IMGFMT_D3D11},
    {"videotoolbox-copy", "videotoolbox", IMGFMT_VIDEOTOOLBOX},
    {"vaapi-copy", "vaapi", IMGFMT_VAAPI},
    {"nvdec-copy", "nvdec", IMGFMT_CUDA},
    {"cuda-copy", "cuda", IMGFMT_CUDA},
    {"vulkan-copy", "vulkan", IMGFMT_VULKAN},
    {"drm-copy", "drm", IMGFMT_DRMPRIME},
    {"dxva2-copy", "dxva2", IMGFMT_DXVA2},
    {"vdpau-copy", "vdpau", IMGFMT_VDPAU},
};

struct mm_mask_session {
    int64_t entry;
    char *previous_hwdec, *requested_hwdec;
    struct mm_mask_config *pending;
    char *scene;
    bool failed;
};

static bool decoder_route(struct MPContext *mpctx, bool *hardware, const struct mask_import **upgrade)
{
    struct track *track = mpctx->current_track[0][STREAM_VIDEO];
    char *method = NULL;
    *upgrade = NULL;
    if (!track || !track->dec || mp_decoder_wrapper_control(track->dec, VDCTRL_GET_HWDEC, &method) != CONTROL_TRUE)
        return false;
    *hardware = method && method[0] && strcmp(method, "no");
    if (!*hardware || !bstr_endswith0(bstr0(method), "-copy"))
        return true;
    for (int i = 0; i < MP_ARRAY_SIZE(imports); i++) {
        if (!strcmp(method, imports[i].copy) && mpctx->demuxer && mpctx->demuxer->seekable) {
            *upgrade = &imports[i];
            return true;
        }
    }
    return false;
}

bool mm_mask_available(struct MPContext *mpctx)
{
    struct mm_mask_session *s = mpctx->foreground_mask;
    struct vo *vo = mpctx->video_out;
    if (!mpctx->playing || mpctx->opts->foreground_mask_protected ||
        !vo || strcmp(vo->driver->name, "gpu-next"))
        return false;
    // Keep an installed model selected while a seek temporarily has no displayed frame.
    if (s && s->entry == mpctx->playing->id)
        return !s->failed;
    if (!vo->config_ok || mpctx->video_pts == MP_NOPTS_VALUE)
        return false;
    bool hardware;
    const struct mask_import *upgrade;
    if (!decoder_route(mpctx, &hardware, &upgrade))
        return false;
    int format = upgrade ? upgrade->format : IMGFMT_NONE;
    return vo_control(vo, VOCTRL_MM_MASK_QUERY, &format) == VO_TRUE;
}

static void restore_decoder(struct MPContext *mpctx, struct mm_mask_session *s)
{
    if (!s || !s->previous_hwdec || !mpctx->playing || s->entry != mpctx->playing->id)
        return;
    char *current = NULL;
    if (mp_property_do("hwdec", M_PROPERTY_GET_STRING, &current, mpctx) == M_PROPERTY_OK &&
        current && !strcmp(current, s->requested_hwdec))
        m_config_set_option_cli(mpctx->mconfig, bstr0("hwdec"), bstr0(s->previous_hwdec), M_SETOPT_BACKUP);
    talloc_free(current);
    TA_FREEP(&s->previous_hwdec);
}

void mm_mask_render_failed(struct MPContext *mpctx)
{
    struct mm_mask_session *s = mpctx->foreground_mask;
    if (!s || !mpctx->playing || s->entry != mpctx->playing->id)
        return;
    int format = IMGFMT_NONE;
    // A queued notification can outlive a clear or reconfiguration.
    if (mpctx->video_out && vo_control(mpctx->video_out, VOCTRL_MM_MASK_QUERY, &format) == VO_TRUE)
        return;
    s->failed = true;
    restore_decoder(mpctx, s);
}

bool mm_mask_update(struct MPContext *mpctx, int operation, struct mm_mask_config *config)
{
    struct vo *vo = mpctx->video_out;
    struct mm_mask_session **session = &mpctx->foreground_mask;
    struct mm_mask_session *s = *session;
    if (operation == VOCTRL_MM_MASK_CLEAR) {
        if (vo)
            vo_control(vo, operation, NULL);
        restore_decoder(mpctx, s);
        TA_FREEP(session);
        return true;
    }
    if (!mm_mask_available(mpctx))
        return false;
    if (operation == VOCTRL_MM_MASK_SCENE) {
        if (s && s->pending) {
            TA_FREEP(&s->scene);
            s->scene = talloc_strdup(s, config->graph);
            return true;
        }
        return vo_control(vo, operation, (void *)config->graph) == VO_TRUE;
    }

    bool hardware;
    const struct mask_import *upgrade;
    bool switching = s && s->pending;
    if (!switching && !decoder_route(mpctx, &hardware, &upgrade))
        return false;
    if (!s) {
        *session = s = talloc_zero(mpctx->command_ctx, struct mm_mask_session);
        s->entry = mpctx->playing->id;
    }
    config->require_hw_surface = switching || hardware;
    if (!switching && !upgrade) {
        bool ok = vo_control(vo, operation, config) == VO_TRUE;
        if (!ok)
            mm_mask_render_failed(mpctx);
        return ok;
    }

    if (!switching) {
        char *previous = NULL;
        if (s->previous_hwdec || mp_property_do("hwdec", M_PROPERTY_GET_STRING, &previous, mpctx) != M_PROPERTY_OK) {
            s->failed = true;
            vo_control(vo, VOCTRL_MM_MASK_CLEAR, NULL);
            restore_decoder(mpctx, s);
            return false;
        }
        s->previous_hwdec = talloc_steal(s, previous);
        s->requested_hwdec = talloc_asprintf(s, "%s,%s", upgrade->native, previous);
    }
    TA_FREEP(&s->pending);
    TA_FREEP(&s->scene);
    s->pending = talloc_memdup(s, config, sizeof(*config));
    s->pending->graph = talloc_strdup(s->pending, config->graph);
    if (!switching && m_config_set_option_cli(mpctx->mconfig, bstr0("hwdec"),
                                              bstr0(s->requested_hwdec), M_SETOPT_BACKUP) < 0) {
        TA_FREEP(session);
        return false;
    }
    return true;
}

void mm_mask_playback_restart(struct MPContext *mpctx)
{
    struct mm_mask_session *s = mpctx->foreground_mask;
    if (!s || !s->pending || !mpctx->playing || s->entry != mpctx->playing->id)
        return;
    struct vo *vo = mpctx->video_out;
    bool hardware;
    const struct mask_import *upgrade;
    bool ok = !mpctx->opts->foreground_mask_protected && vo && vo->config_ok &&
        decoder_route(mpctx, &hardware, &upgrade) && hardware && !upgrade &&
        vo_control(vo, VOCTRL_MM_MASK_CONFIGURE, s->pending) == VO_TRUE &&
        (!s->scene || vo_control(vo, VOCTRL_MM_MASK_SCENE, s->scene) == VO_TRUE);
    TA_FREEP(&s->pending);
    TA_FREEP(&s->scene);
    if (ok) {
        vo_redraw(vo);
    } else {
        s->failed = true;
        if (vo)
            vo_control(vo, VOCTRL_MM_MASK_CLEAR, NULL);
        restore_decoder(mpctx, s);
    }
}
