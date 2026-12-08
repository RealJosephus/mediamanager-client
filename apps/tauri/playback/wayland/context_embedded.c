/* SPDX-License-Identifier: GPL-3.0-or-later */
#include <wayland-client.h>
#include "context.h"
#include "utils.h"
#include "surface.h"

struct priv {
    struct mpvk_ctx vk;
    struct mm_wayland_host *host;
};

static void wake(void *context)
{
    vo_wakeup(context);
}

static void uninit(struct ra_ctx *ctx)
{
    struct priv *p = ctx->priv;
    if (p && p->host)
        p->host->listen(p->host, NULL, NULL);
    ra_vk_ctx_uninit(ctx);
    if (p)
        mpvk_uninit(&p->vk);
    if (p && p->host) {
        wl_surface_attach(p->host->surface, NULL, 0, 0);
        wl_surface_commit(p->host->surface);
        wl_display_flush(p->host->display);
    }
}

static bool init(struct ra_ctx *ctx)
{
    if (ctx->opts.probing || ctx->vo->opts->WinID == 0)
        return false;
    struct priv *p = ctx->priv = talloc_zero(ctx, struct priv);
    p->host = (struct mm_wayland_host *)(intptr_t)ctx->vo->opts->WinID;
    if (!mpvk_init(&p->vk, ctx, VK_KHR_WAYLAND_SURFACE_EXTENSION_NAME))
        goto failed;
    VkWaylandSurfaceCreateInfoKHR info = {
        .sType = VK_STRUCTURE_TYPE_WAYLAND_SURFACE_CREATE_INFO_KHR,
        .display = p->host->display,
        .surface = p->host->surface,
    };
    if (vkCreateWaylandSurfaceKHR(p->vk.vkinst->instance, &info, NULL, &p->vk.surface) != VK_SUCCESS)
        goto failed;
    /* A hidden subsurface may stop receiving frame callbacks. Mailbox keeps shutdown cancellable. */
    if (!ra_vk_ctx_init(ctx, &p->vk, (struct ra_ctx_params){0}, VK_PRESENT_MODE_MAILBOX_KHR))
        goto failed;
    p->host->listen(p->host, wake, ctx->vo);
    return true;
failed:
    uninit(ctx);
    return false;
}

static bool reconfig(struct ra_ctx *ctx)
{
    struct priv *p = ctx->priv;
    int width = 0, height = 0;
    p->host->size(p->host, &width, &height);
    if (width <= 0 || height <= 0)
        return false;
    return ra_vk_ctx_resize(ctx, width, height);
}

static int control(struct ra_ctx *ctx, int *events, int request, void *arg)
{
    if (request != VOCTRL_CHECK_EVENTS)
        return VO_NOTIMPL;
    struct priv *p = ctx->priv;
    int width = 0, height = 0;
    p->host->size(p->host, &width, &height);
    if (width > 0 && height > 0 && (width != ctx->vo->dwidth || height != ctx->vo->dheight)) {
        if (!ra_vk_ctx_resize(ctx, width, height))
            return VO_ERROR;
        *events |= VO_EVENT_RESIZE | VO_EVENT_EXPOSE;
    }
    return VO_TRUE;
}

const struct ra_ctx_fns ra_ctx_vulkan_wayland_embed = {
    .type = "vulkan",
    .name = "wayland-embed",
    .description = "Caller-owned Wayland subsurface",
    .init = init,
    .uninit = uninit,
    .reconfig = reconfig,
    .control = control,
};
