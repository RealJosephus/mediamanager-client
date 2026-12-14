// SPDX-License-Identifier: GPL-3.0-or-later
#pragma once

#include "movie-inference.h"
#include "movie-scene.h"
#include <EGL/egl.h>
#include <EGL/eglext.h>
#include <GLES3/gl3.h>
#include <chrono>

namespace spatial_depth {
class MovieRenderer {
public:
    MovieRenderer(MovieInference& worker, int width, int height, int periodUs, float strength);
    ~MovieRenderer();
    void open(ANativeWindow* target, const char* sceneShader, const char* normalizeShader, const char* dibrShader,
              bool compositor = false);
    ANativeWindow* inputWindow() const;
    bool present(bool depthActive);
    std::string diagnostics() const;
    std::optional<std::int64_t> displayedDepthPts() const { return shownDepth; }
    std::optional<std::int64_t> capturedPicturePts() const { return pictures[nextPicture ^ 1].pts; }

private:
    using Clock = std::chrono::steady_clock;
    struct Picture {
        GLuint texture{};
        std::optional<std::int64_t> pts;
        Clock::time_point due;
    };
    void capture(Clock::time_point now);
    void collect();
    void draw(const Picture& picture);
    void targetTexture(GLuint texture, int w, int h);
    void sampleGrid(GLuint texture, GLuint grid);
    SceneSummary summarize(GLuint texture);

    MovieInference& worker;
    const int width, height, period;
    const float strength;
    MovieScene scene;
    AImageReader* reader{};
    AImage* acquiring{};
    int acquireFence = -1;
    EGLDisplay display = EGL_NO_DISPLAY;
    EGLContext context = EGL_NO_CONTEXT;
    EGLSurface previousDraw = EGL_NO_SURFACE, previousRead = EGL_NO_SURFACE, window = EGL_NO_SURFACE;
    GLuint captureProgram{}, sampleProgram{}, sceneProgram{}, normalizeProgram{}, dibrProgram{};
    GLuint framebuffer{}, sampleTexture{}, summaryTexture{}, rawTexture{}, externalTexture{};
    std::array<GLuint, 2> colorGrids{};
    std::array<GLuint, 2> depthTextures{};
    std::array<Picture, 2> pictures{};
    std::optional<MovieImage> pendingImage;
    DepthRequest pendingRequest{};
    size_t nextPicture{}, nextMap{};
    std::optional<std::int64_t> shownPts, shownDepth;
    bool mapsChanged{}, timelineRestart{}, enabled = true;
    uint64_t captured{}, submitted{}, completed{}, draws{}, mono{}, discarded{};
    double inferenceMs{}, maxInferenceMs{}, renderMs{};
    double deliveryMs{}, maxDeliveryMs{};
    std::int64_t maxMapAge{};
    std::int64_t pictureQueuedNs{};
};
}
