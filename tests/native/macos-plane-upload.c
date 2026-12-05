#include <libplacebo/gpu.h>
#include <libplacebo/log.h>
#include <libplacebo/vulkan.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>

int main(void)
{
    uint8_t input[128 * 72], output[sizeof(input)];
    for (size_t i = 0; i < sizeof(input); i++)
        input[i] = (uint8_t)(i * 13 + i / 128);

    pl_log log = pl_log_create(PL_API_VER, pl_log_params(
        .log_cb = pl_log_simple, .log_priv = stderr, .log_level = PL_LOG_INFO));
    pl_vulkan vk = pl_vulkan_create(log, pl_vulkan_params(.allow_software = true));
    if (!vk) {
        pl_log_destroy(&log);
        return 1;
    }

    pl_fmt fmt = pl_find_fmt(vk->gpu, PL_FMT_UNORM, 1, 8, 8,
                             PL_FMT_CAP_SAMPLEABLE | PL_FMT_CAP_HOST_READABLE);
    pl_tex texture = fmt ? pl_tex_create(vk->gpu, pl_tex_params(
        .w = 128, .h = 72, .format = fmt, .sampleable = true,
        .host_writable = true, .host_readable = true)) : NULL;
    bool matches = texture &&
        pl_tex_upload(vk->gpu, pl_tex_transfer_params(.tex = texture, .ptr = input)) &&
        pl_tex_download(vk->gpu, pl_tex_transfer_params(.tex = texture, .ptr = output)) &&
        !memcmp(input, output, sizeof(input));
    pl_tex_destroy(vk->gpu, &texture);
    pl_vulkan_destroy(&vk);
    pl_log_destroy(&log);
    if (!matches)
        return 1;
    puts("A 128x72 decoded luma plane survived a Metal texture upload and readback.");
    return 0;
}
