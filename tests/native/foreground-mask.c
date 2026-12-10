// Readback belongs only to the pixel test. The production mask textures are GPU-only.
#include "mask-gpu.h"
#include <libplacebo/shaders/custom.h>
#if defined(MM_MASK_TEST_GLES)
#include <EGL/egl.h>
#include <EGL/eglext.h>
#include <GLES3/gl3.h>
#include <GLES2/gl2ext.h>
#include <libplacebo/opengl.h>
#elif defined(_WIN32) && !defined(MM_MASK_TEST_VULKAN)
#include <libplacebo/d3d11.h>
#else
#include <libplacebo/vulkan.h>
#endif
#include <assert.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

enum { W = 256, H = 144, N = W * H };

static void *read_file(const char *path, size_t expected)
{
    FILE *f = fopen(path, "rb");
    assert(f && !fseek(f, 0, SEEK_END));
    long len = ftell(f);
    assert(len > 0 && (!expected || (size_t)len == expected));
    rewind(f);
    char *buf = calloc(len + 1, 1);
    assert(buf && fread(buf, 1, len, f) == (size_t)len);
    fclose(f);
    return buf;
}

static void probe(pl_dispatch dp, pl_gpu gpu, pl_tex mask, pl_tex out, unsigned char *dst)
{
    pl_shader sh = pl_dispatch_begin(dp);
    struct pl_shader_desc sampler = {
        .desc = {.name = "confidence", .type = PL_DESC_SAMPLED_TEX}, .binding.object = mask,
    };
    assert(pl_shader_custom(sh, &(struct pl_custom_shader) {
        .output = PL_SHADER_SIG_COLOR, .descriptors = &sampler, .num_descriptors = 1,
        .body = "color=texelFetch(confidence,ivec2(gl_FragCoord.xy),0);",
    }));
    assert(pl_dispatch_finish(dp, pl_dispatch_params(.shader = &sh, .target = out)));
    assert(pl_tex_download(gpu, pl_tex_transfer_params(.tex = out, .ptr = dst)));
}

int main(int argc, char **argv)
{
    assert(argc == 4);
    char *graph = read_file(argv[1], 0);
    unsigned char *rgba = read_file(argv[2], N * 4), *reference = read_file(argv[3], N);
    pl_log log = pl_log_create(PL_API_VER, pl_log_params(.log_cb = pl_log_simple, .log_level = PL_LOG_INFO));
#if defined(MM_MASK_TEST_GLES)
    EGLDisplay display = eglGetDisplay(EGL_DEFAULT_DISPLAY);
    EGLConfig cfg;
    EGLint count;
    assert(eglInitialize(display, NULL, NULL));
    const EGLint attr[] = {EGL_RENDERABLE_TYPE, EGL_OPENGL_ES3_BIT, EGL_SURFACE_TYPE, EGL_PBUFFER_BIT, EGL_NONE};
    assert(eglChooseConfig(display, attr, &cfg, 1, &count) && count == 1);
    EGLSurface surface = eglCreatePbufferSurface(display, cfg, (EGLint[]){EGL_WIDTH, 1, EGL_HEIGHT, 1, EGL_NONE});
    EGLContext ctx = eglCreateContext(display, cfg, EGL_NO_CONTEXT, (EGLint[]){EGL_CONTEXT_CLIENT_VERSION, 3, EGL_NONE});
    assert(eglMakeCurrent(display, surface, surface, ctx));
    pl_opengl device = pl_opengl_create(log, pl_opengl_params(.get_proc_addr = eglGetProcAddress, .allow_software = true));
#elif defined(_WIN32) && !defined(MM_MASK_TEST_VULKAN)
    pl_d3d11 device = pl_d3d11_create(log, pl_d3d11_params());
#else
    pl_vulkan device = pl_vulkan_create(log, pl_vulkan_params(.allow_software = true));
#endif
    assert(device);
    pl_gpu gpu = device->gpu;
    pl_dispatch dp = pl_dispatch_create(log, gpu);
    pl_fmt fmt = pl_find_named_fmt(gpu, "rgba8");
    pl_tex movie = pl_tex_create(gpu, pl_tex_params(.w=W, .h=H, .format=fmt, .sampleable=true, .initial_data=rgba));
    for (int y = 0; y < H; y++) {
        for (int x = 0; x < W / 2; x++) {
            for (int c = 0; c < 4; c++) {
                unsigned char *left = &rgba[4 * (y * W + x) + c], *right = &rgba[4 * (y * W + W - 1 - x) + c];
                unsigned char t = *left;
                *left = *right;
                *right = t;
            }
        }
    }
    pl_tex mirrored = pl_tex_create(gpu, pl_tex_params(.w=W, .h=H, .format=fmt, .sampleable=true, .initial_data=rgba));
    pl_tex out = pl_tex_create(gpu, pl_tex_params(.w=W, .h=H, .format=pl_find_named_fmt(gpu,"r8"),
                                                 .renderable=true, .host_readable=true));
    struct pl_frame frame = {
        .num_planes=1, .planes[0]={.texture=movie, .components=4, .component_mapping={0,1,2,3}},
        .color=pl_color_space_srgb, .repr=pl_color_repr_rgb,
    };
#if defined(MM_MASK_TEST_GLES)
    // Same external sampler used by mpv's Android AImageReader mapper.
    pl_tex external = NULL;
    GLuint external_name = 0;
    EGLImageKHR image = EGL_NO_IMAGE_KHR;
    if (strstr(eglQueryString(display, EGL_EXTENSIONS), "EGL_KHR_gl_texture_2D_image") &&
        strstr((const char *)glGetString(GL_EXTENSIONS), "GL_OES_EGL_image_external_essl3")) {
        PFNEGLCREATEIMAGEKHRPROC create = (PFNEGLCREATEIMAGEKHRPROC)eglGetProcAddress("eglCreateImageKHR");
        PFNGLEGLIMAGETARGETTEXTURE2DOESPROC bind = (PFNGLEGLIMAGETARGETTEXTURE2DOESPROC)eglGetProcAddress("glEGLImageTargetTexture2DOES");
        GLuint input = pl_opengl_unwrap(gpu, movie, NULL, NULL, NULL);
        assert(create && bind && input);
        image = create(display, ctx, EGL_GL_TEXTURE_2D_KHR, (EGLClientBuffer)(uintptr_t)input,
                       (EGLint[]){EGL_IMAGE_PRESERVED_KHR, EGL_TRUE, EGL_NONE});
        assert(image != EGL_NO_IMAGE_KHR);
        glGenTextures(1, &external_name);
        glBindTexture(GL_TEXTURE_EXTERNAL_OES, external_name);
        bind(GL_TEXTURE_EXTERNAL_OES, image);
        glBindTexture(GL_TEXTURE_EXTERNAL_OES, 0);
        assert(glGetError() == GL_NO_ERROR);
        external = pl_opengl_wrap(gpu, pl_opengl_wrap_params(.texture=external_name, .width=W, .height=H,
                                   .target=GL_TEXTURE_EXTERNAL_OES, .iformat=GL_RGBA8));
        assert(external && external->sampler_type == PL_SAMPLER_EXTERNAL);
        frame.planes[0].texture = external;
        puts("Testing EGLImage external texture import");
    }
#endif
    struct mm_mask_config config = {.graph=graph, .width=W, .height=H, .output_width=W, .output_height=H,
                                    .hz=10, .threshold=.5, .temporal=1};
    struct mm_mask_gpu *m = mm_mask_open(gpu, log, &config);
    assert(m && movie && mirrored && out);
    pl_tex confidence = mm_mask_sample(m, &frame, 1., W, H);
    assert(confidence && mm_mask_sample(m, &frame, 1.04, W, H) == confidence);
    unsigned char pixels[N];
    probe(dp, gpu, confidence, out, pixels);
    int intersect=0, either=0, error=0;
    for (int i=0; i<N; i++) {
        int a=pixels[i]>=128, b=reference[i]>=128;
        intersect += a && b;
        either += a || b;
        error += abs(pixels[i]-reference[i]);
    }
    printf("R8 vs MediaPipe CPU: IoU %.5f, MAE %.5f\n", (double)intersect/either, (double)error/(255*N));
    fflush(stdout);
    assert(intersect > .96 * either && error < .025 * 255 * N);

    // A solid comment covers the frame. Only its foreground pixels should disappear.
    unsigned char white = 255;
    pl_tex glyph = pl_tex_create(gpu, pl_tex_params(.w=W, .h=H, .format=pl_find_named_fmt(gpu,"r8"),
                                                   .sampleable=true, .host_writable=true));
    for (int i=0; i<N; i++) pixels[i] = white;
    assert(pl_tex_upload(gpu, pl_tex_transfer_params(.tex=glyph,.ptr=pixels)));
    pl_tex layer = pl_tex_create(gpu, pl_tex_params(.w=W,.h=H,.format=fmt,.renderable=true,.blit_dst=true,.host_readable=true));
    pl_tex_clear(gpu, layer, (float[4]){0});
    pl_rect2d rect = {.x1=W, .y1=H};
    assert(mm_mask_glyph(m, layer, glyph, rect, rect, rect, (float[4]){1,1,1,1}, 1., true));
    assert(pl_tex_download(gpu, pl_tex_transfer_params(.tex=layer, .ptr=rgba)));
    int disagreements=0;
    for (int i=0; i<N; i++) disagreements += (rgba[4*i+3]<128) != (reference[i]>=128);
    assert(disagreements < .025 * N);
    // At a cut, the first on-time sample must replace the old silhouette even with full temporal smoothing.
    frame.planes[0].texture = mirrored;
    pl_tex next = mm_mask_sample(m, &frame, 1.101, W, H);
    assert(next && next != confidence);
    pl_tex_clear(gpu, layer, (float[4]){0});
    assert(mm_mask_glyph(m, layer, glyph, rect, rect, rect, (float[4]){1,1,1,1}, 1.101, false));
    assert(pl_tex_download(gpu, pl_tex_transfer_params(.tex=layer, .ptr=rgba)));
    assert(rgba[4 * (72 * W + 76) + 3] > 245 && rgba[4 * (72 * W + 180) + 3] < 10);
    assert(mm_mask_sample(m, &frame, 1.199, W, H) == next);
    assert(mm_mask_sample(m, &frame, 1.200, W, H) == confidence);
    mm_mask_reset(m);
    assert(!mm_mask_glyph(m, layer, glyph, rect, rect, rect, (float[4]){1,1,1,1}, 2., true));
    mm_mask_close(&m);
#if defined(MM_MASK_TEST_GLES)
    if (external) {
        PFNEGLDESTROYIMAGEKHRPROC destroy = (PFNEGLDESTROYIMAGEKHRPROC)eglGetProcAddress("eglDestroyImageKHR");
        pl_tex_destroy(gpu, &external);
        glDeleteTextures(1, &external_name);
        assert(destroy(display, image));
    }
#endif
    pl_tex_destroy(gpu,&layer);
    pl_tex_destroy(gpu,&glyph);
    pl_tex_destroy(gpu,&movie);
    pl_tex_destroy(gpu,&mirrored);
    pl_tex_destroy(gpu,&out);
    pl_dispatch_destroy(&dp);
#if defined(MM_MASK_TEST_GLES)
    pl_opengl_destroy(&device);
    eglMakeCurrent(display, EGL_NO_SURFACE, EGL_NO_SURFACE, EGL_NO_CONTEXT);
    eglDestroyContext(display, ctx);
    eglDestroySurface(display, surface);
    eglTerminate(display);
#elif defined(_WIN32) && !defined(MM_MASK_TEST_VULKAN)
    pl_d3d11_destroy(&device);
#else
    pl_vulkan_destroy(&device);
#endif
    pl_log_destroy(&log);
    free(rgba); free(reference); free(graph);
}
