#include "movie-renderer.h"
#include "zipdepth-decoder.h"
#include <chrono>
#include <cstring>
#include <fstream>
#include <iostream>
#include <stdexcept>
#include <thread>
#include <vector>

namespace {
constexpr int width = 512, height = 288;
void check(bool valid, const char* message) {
    if (!valid) throw std::runtime_error(message);
}
std::string readShader(const char* path) {
    std::ifstream file(path);
    check(file.good(), "Cannot open the shipped depth shader");
    return {std::istreambuf_iterator<char>(file), {}};
}

struct TestEgl {
    EGLDisplay display = eglGetDisplay(EGL_DEFAULT_DISPLAY);
    EGLContext context = EGL_NO_CONTEXT;
    EGLSurface surface = EGL_NO_SURFACE;
    void open() {
        check(eglInitialize(display, nullptr, nullptr), "Cannot initialize test EGL");
        EGLint attributes[] = {EGL_RENDERABLE_TYPE, EGL_OPENGL_ES3_BIT_KHR, EGL_SURFACE_TYPE, EGL_WINDOW_BIT | EGL_PBUFFER_BIT,
            EGL_RED_SIZE, 8, EGL_GREEN_SIZE, 8, EGL_BLUE_SIZE, 8, EGL_ALPHA_SIZE, 8, EGL_NONE};
        EGLConfig config;
        EGLint count;
        check(eglChooseConfig(display, attributes, &config, 1, &count) && count == 1, "Missing EGL configuration");
        EGLint version[] = {EGL_CONTEXT_CLIENT_VERSION, 3, EGL_NONE};
        EGLint size[] = {EGL_WIDTH, 8, EGL_HEIGHT, 8, EGL_NONE};
        context = eglCreateContext(display, config, EGL_NO_CONTEXT, version);
        surface = eglCreatePbufferSurface(display, config, size);
        check(context && surface && eglMakeCurrent(display, surface, surface, context), "Cannot bind test EGL");
    }
    ~TestEgl() {
        eglMakeCurrent(display, EGL_NO_SURFACE, EGL_NO_SURFACE, EGL_NO_CONTEXT);
        if (surface) eglDestroySurface(display, surface);
        if (context) eglDestroyContext(display, context);
        eglTerminate(display);
    }
};
}

int run_depth_presentation(const ncnn::VulkanDevice& gpu, char** args) {
    std::cout << "Stereo device " << gpu.info.device_name() << " packed FP16=" << gpu.info.support_fp16_packed()
              << " storage FP16=" << gpu.info.support_fp16_storage() << " YCbCr=" << gpu.info.support_ycbcr_conversion()
              << " hardware buffer=" << gpu.info.support_VK_ANDROID_external_memory_android_hardware_buffer()
              << " foreign queue=" << gpu.info.support_VK_EXT_queue_family_foreign() << std::endl;
    check(spatial_depth::MovieInference::supported(gpu), "Vulkan stereo presentation is unavailable");
    TestEgl egl;
    egl.open();
    AImageReader* raw = nullptr;
    check(AImageReader_newWithUsage(width * 2, height, AIMAGE_FORMAT_RGBA_8888,
          AHARDWAREBUFFER_USAGE_GPU_COLOR_OUTPUT | AHARDWAREBUFFER_USAGE_CPU_READ_OFTEN, 4, &raw) == AMEDIA_OK,
          "Cannot create an eye-pair observation surface");
    std::unique_ptr<AImageReader, decltype(&AImageReader_delete)> output(raw, AImageReader_delete);
    ANativeWindow* window = nullptr;
    check(AImageReader_getWindow(raw, &window) == AMEDIA_OK && window, "Cannot open the eye-pair window");
    spatial_depth::MovieInference model(gpu, args[2], args[3], args[4], args[5], width, height, readShader(args[11]), 1, 2);
    spatial_depth::MovieRenderer renderer(model, width, height, 500000, 1.0f);
    renderer.open(window, readShader(args[7]).c_str(), readShader(args[8]).c_str(), readShader(args[9]).c_str());
    std::ofstream pairs(args[10], std::ios::binary);
    check(pairs.good(), "Cannot open the eye-pair observations");
    bool visible = false;
    auto present = [&](bool active) {
        bool submitted = renderer.present(active);
        check(!visible || submitted, "The movie layer disappeared between queued eye pairs");
        visible = submitted;
    };
    auto renderEyes = [&](bool active, std::optional<int64_t> expectedDepth) {
        auto deadline = std::chrono::steady_clock::now() + std::chrono::seconds(70);
        while (std::chrono::steady_clock::now() < deadline) {
            present(active);
            check(eglGetCurrentSurface(EGL_DRAW) == egl.surface, "Depth presentation changed the OpenXR draw surface");
            AImage* image = nullptr;
            auto status = AImageReader_acquireLatestImage(raw, &image);
            std::unique_ptr<AImage, spatial_depth::DeleteImage> hold(image);
            check(status == AMEDIA_OK || status == AMEDIA_IMGREADER_NO_BUFFER_AVAILABLE, "Eye image acquisition failed");
            if (image && renderer.displayedDepthPts() == expectedDepth) {
                AHardwareBuffer* buffer = nullptr;
                check(AImage_getHardwareBuffer(image, &buffer) == AMEDIA_OK && buffer, "Missing eye-pair buffer");
                AHardwareBuffer_Desc desc{};
                AHardwareBuffer_describe(buffer, &desc);
                check(desc.width == 2 * width && desc.height == height && desc.stride >= desc.width &&
                      desc.format == AHARDWAREBUFFER_FORMAT_R8G8B8A8_UNORM, "Unexpected eye-pair layout");
                std::vector<char> rows(4 * desc.width * desc.height);
                void* pixels = nullptr;
                check(!AHardwareBuffer_lock(buffer, AHARDWAREBUFFER_USAGE_CPU_READ_OFTEN, -1, nullptr, &pixels),
                      "Cannot read the rendered test pixels");
                for (uint32_t y = 0; y < desc.height; ++y)
                    std::memcpy(rows.data() + 4 * y * desc.width, static_cast<const char*>(pixels) + 4 * y * desc.stride, 4 * desc.width);
                AHardwareBuffer_unlock(buffer, nullptr);
                return rows;
            }
            std::this_thread::sleep_for(std::chrono::milliseconds(4));
        }
        throw std::runtime_error("No eye pair with the decoded picture's PTS: " + renderer.diagnostics());
    };
    std::vector<char> openingColor;
    decode_movie(args[6], renderer.inputWindow(), [&](int index, int64_t pts, AMediaFormat*, AMediaFormat*) {
        const auto stereo = renderEyes(true, pts);
        std::cout << "Stereo frame " << renderer.diagnostics() << std::endl;
        pairs.write(stereo.data(), stereo.size());
        check(pairs.good(), "Writing the rendered eyes failed");
        if (index == 0 || index == 3) {
            const auto mono = renderEyes(false, std::nullopt);
            if (index == 0) openingColor = mono;
            else check(mono == openingColor, "The repeated original picture changed after the cut");
            for (int y = 0; y < height; ++y) {
                const auto* left = mono.data() + y * 8 * width;
                check(!std::memcmp(left, left + 4 * width, 4 * width), "Bypassing depth must restore identical eyes");
            }
            check(renderEyes(true, pts) == stereo, "Re-enabling depth must restore the paused stereo picture");
            if (index == 3) std::cout << "Restored stereo " << renderer.diagnostics() << std::endl;
        }
    });
    // Rewind against the same live renderer and let the next two cuts overtake the worker.
    // Wait only for acquisition, so old results really arrive during a different shot.
    decode_movie(args[6], renderer.inputWindow(), [&](int index, int64_t pts, AMediaFormat*, AMediaFormat*) {
        if (index == 3) {
            const auto stereo = renderEyes(true, pts);
            std::ofstream replay(std::string(args[10]) + ".replay", std::ios::binary);
            replay.write(stereo.data(), stereo.size());
            check(replay.good(), "Writing the rewound eye pair failed");
            std::cout << "Rewound stereo " << renderer.diagnostics() << std::endl;
            check(renderEyes(false, std::nullopt) == openingColor, "The repeated original picture changed after rewind");
            return;
        }
        const auto deadline = std::chrono::steady_clock::now() + std::chrono::seconds(10);
        do {
            present(true);
            AImage* image = nullptr;
            const auto status = AImageReader_acquireLatestImage(raw, &image);
            std::unique_ptr<AImage, spatial_depth::DeleteImage> hold(image);
            check(status == AMEDIA_OK || status == AMEDIA_IMGREADER_NO_BUFFER_AVAILABLE, "Cannot drain the eye surface during rewind");
            if (renderer.capturedPicturePts() == pts) return;
            std::this_thread::sleep_for(std::chrono::milliseconds(2));
        } while (std::chrono::steady_clock::now() < deadline);
        throw std::runtime_error("No decoded picture during rewind: " + renderer.diagnostics());
    });
    return 0;
}
