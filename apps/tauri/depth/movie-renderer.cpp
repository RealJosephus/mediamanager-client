// SPDX-License-Identifier: GPL-3.0-or-later
#include "movie-renderer.h"
#include <android/data_space.h>
#include <android/log.h>
#include <GLES2/gl2ext.h>
#include <dlfcn.h>
#include <cerrno>
#include <poll.h>
#include <sstream>
#include <time.h>
#include <unistd.h>
#include <stdexcept>
#include <string>

namespace spatial_depth {
namespace {
const char* vertex = R"(#version 300 es
out vec2 uv;
void main() {
    uv = vec2((gl_VertexID << 1) & 2, gl_VertexID & 2);
    gl_Position = vec4(uv * 2.0 - 1.0, 0.0, 1.0);
})";
const char* captureFragment = R"(#version 300 es
#extension GL_OES_EGL_image_external_essl3 : require
precision highp float;
uniform highp samplerExternalOES image;
uniform vec4 crop;
in vec2 uv;
out vec4 result;
void main() { result = vec4(texture(image, crop.xy + uv * crop.zw).rgb, 1.0); })";
const char* sampleFragment = R"(#version 300 es
precision highp float;
precision highp int;
uniform highp sampler2D image;
uniform bool packedPairs;
in vec2 uv;
out vec4 result;
void main() {
    // At an even cell size the sample center is exactly between two texels.
    // Select the right/bottom pair explicitly, without filtering binary16 bytes.
    highp ivec2 at = (ivec2(gl_FragCoord.xy) * 2 + 1) * textureSize(image, 0) / ivec2(32, 18);
    result = packedPairs ? texelFetch(image, at, 0) : texture(image, uv);
})";

void require(bool ok, const char* message) {
    if (!ok) throw std::runtime_error(message);
}
void checkGl(const char* operation) {
    auto error = glGetError();
    if (error) throw std::runtime_error(std::string(operation) + " (OpenGL ES " + std::to_string(error) + ")");
}
void attach(GLuint program, GLenum stage, const char* text) {
    GLuint shader = glCreateShader(stage);
    glShaderSource(shader, 1, &text, nullptr);
    glCompileShader(shader);
    GLint ok;
    glGetShaderiv(shader, GL_COMPILE_STATUS, &ok);
    char log[512]{};
    if (ok) glAttachShader(program, shader);
    else glGetShaderInfoLog(shader, sizeof(log), nullptr, log);
    glDeleteShader(shader);
    if (!ok) throw std::runtime_error(std::string("Depth shader compilation failed: ") + log);
}
GLuint program(const char* fragment) {
    GLuint id = glCreateProgram();
    try {
        attach(id, GL_VERTEX_SHADER, vertex);
        attach(id, GL_FRAGMENT_SHADER, fragment);
        glLinkProgram(id);
        GLint ok;
        glGetProgramiv(id, GL_LINK_STATUS, &ok);
        require(ok, "Cannot link the depth presentation shaders");
    } catch (...) { glDeleteProgram(id); throw; }
    return id;
}
void setupTexture(GLuint texture, GLenum target, GLint filter) {
    glBindTexture(target, texture);
    glTexParameteri(target, GL_TEXTURE_MIN_FILTER, filter);
    glTexParameteri(target, GL_TEXTURE_MAG_FILTER, filter);
    glTexParameteri(target, GL_TEXTURE_WRAP_S, GL_CLAMP_TO_EDGE);
    glTexParameteri(target, GL_TEXTURE_WRAP_T, GL_CLAMP_TO_EDGE);
}
void storage(GLuint& texture, int w, int h, GLenum format) {
    glGenTextures(1, &texture);
    setupTexture(texture, GL_TEXTURE_2D, GL_LINEAR);
    glTexStorage2D(GL_TEXTURE_2D, 1, format, w, h);
}
void importTexture(EGLDisplay display, AHardwareBuffer* buffer, GLenum target, GLuint texture, GLint filter) {
    static auto client = reinterpret_cast<PFNEGLGETNATIVECLIENTBUFFERANDROIDPROC>(eglGetProcAddress("eglGetNativeClientBufferANDROID"));
    static auto create = reinterpret_cast<PFNEGLCREATEIMAGEKHRPROC>(eglGetProcAddress("eglCreateImageKHR"));
    static auto destroy = reinterpret_cast<PFNEGLDESTROYIMAGEKHRPROC>(eglGetProcAddress("eglDestroyImageKHR"));
    static auto bind = reinterpret_cast<PFNGLEGLIMAGETARGETTEXTURE2DOESPROC>(eglGetProcAddress("glEGLImageTargetTexture2DOES"));
    require(client && create && destroy && bind, "EGL hardware buffer import is unavailable");
    EGLint attributes[] = {EGL_IMAGE_PRESERVED_KHR, EGL_TRUE, EGL_NONE};
    EGLImageKHR image = create(display, EGL_NO_CONTEXT, EGL_NATIVE_BUFFER_ANDROID, client(buffer), attributes);
    require(image != EGL_NO_IMAGE_KHR, "Cannot import the hardware buffer into EGL");
    setupTexture(texture, target, filter);
    bind(target, image);
    destroy(display, image); // The texture sibling keeps the storage alive.
    checkGl("Binding the hardware buffer");
}
void bindTexture(GLuint id, const char* uniform, int unit, GLuint texture) {
    glActiveTexture(GL_TEXTURE0 + unit);
    glBindTexture(GL_TEXTURE_2D, texture);
    glUniform1i(glGetUniformLocation(id, uniform), unit);
}
}

MovieRenderer::MovieRenderer(MovieInference& inference, int w, int h, int periodUs, float amount)
    : worker(inference), width(w), height(h), period(periodUs), strength(amount) {
    require(width > 0 && height > 0 && period > 0 && period <= 1000000 && strength > 0 && strength <= 1,
            "Invalid depth presentation settings");
}

void MovieRenderer::open(ANativeWindow* target, const char* sceneShader, const char* normalizeShader, const char* dibrShader,
                         bool compositor) {
    display = eglGetCurrentDisplay();
    context = eglGetCurrentContext();
    previousDraw = eglGetCurrentSurface(EGL_DRAW);
    previousRead = eglGetCurrentSurface(EGL_READ);
    EGLint id, found;
    EGLConfig config;
    require(eglQueryContext(display, context, EGL_CONFIG_ID, &id), "Missing headset EGL context");
    EGLint attributes[] = {EGL_CONFIG_ID, id, EGL_NONE};
    require(eglChooseConfig(display, attributes, &config, 1, &found) && found == 1, "Missing headset EGL configuration");
    window = eglCreateWindowSurface(display, config, target, nullptr);
    GLint maxTextureSize = 0;
    glGetIntegerv(GL_MAX_TEXTURE_SIZE, &maxTextureSize);
    require(worker.depthWidth() <= maxTextureSize && worker.depthHeight() <= maxTextureSize,
            "The selected depth map exceeds the GLES texture limit");
    EGLint w, h;
    require(window && eglQuerySurface(display, window, EGL_WIDTH, &w) && eglQuerySurface(display, window, EGL_HEIGHT, &h) &&
            w == int64_t(width) * 2 && h == height, "The headset cannot fit both full-resolution depth views");
    captureProgram = program(captureFragment);
    sampleProgram = program(sampleFragment);
    sceneProgram = program(sceneShader);
    normalizeProgram = program(normalizeShader);
    dibrProgram = program(dibrShader);
    glDisable(GL_DITHER); // The packed depth samples must preserve their exact bytes.
    glGenFramebuffers(1, &framebuffer);
    storage(sampleTexture, 16, 9, GL_RGBA8);
    storage(summaryTexture, 17, 1, GL_RGBA8);
    for (auto& grid : colorGrids) storage(grid, 16, 9, GL_RGBA8);
    for (auto& picture : pictures) storage(picture.texture, width, height, GL_RGBA8);
    for (auto& texture : depthTextures) storage(texture, worker.depthWidth(), worker.depthHeight(), GL_R8);
    checkGl("Allocating the depth presentation textures");
    const int format = compositor ? AIMAGE_FORMAT_RGBA_8888 : AIMAGE_FORMAT_PRIVATE;
    require(AImageReader_newWithUsage(width, height, format, AHARDWAREBUFFER_USAGE_GPU_SAMPLED_IMAGE, 4,
            &reader) == AMEDIA_OK, "Cannot create a sampled decoder surface");
}

ANativeWindow* MovieRenderer::inputWindow() const {
    ANativeWindow* input = nullptr;
    require(AImageReader_getWindow(reader, &input) == AMEDIA_OK && input, "Missing decoder surface");
    return input;
}

void MovieRenderer::targetTexture(GLuint texture, int w, int h) {
    glBindFramebuffer(GL_FRAMEBUFFER, framebuffer);
    glFramebufferTexture2D(GL_FRAMEBUFFER, GL_COLOR_ATTACHMENT0, GL_TEXTURE_2D, texture, 0);
    require(glCheckFramebufferStatus(GL_FRAMEBUFFER) == GL_FRAMEBUFFER_COMPLETE, "Incomplete depth framebuffer");
    glViewport(0, 0, w, h);
}

void MovieRenderer::sampleGrid(GLuint texture, GLuint grid) {
    targetTexture(grid, 16, 9);
    glUseProgram(sampleProgram);
    bindTexture(sampleProgram, "image", 0, texture);
    glUniform1i(glGetUniformLocation(sampleProgram, "packedPairs"), texture == rawTexture);
    glDrawArrays(GL_TRIANGLES, 0, 3);
}

SceneSummary MovieRenderer::summarize(GLuint texture) {
    GLuint current = colorGrids[captured % 2];
    sampleGrid(texture, current);
    targetTexture(summaryTexture, 17, 1);
    glUseProgram(sceneProgram);
    bindTexture(sceneProgram, "currentGrid", 0, current);
    bindTexture(sceneProgram, "previousGrid", 1, captured ? colorGrids[(captured - 1) % 2] : current);
    glDrawArrays(GL_TRIANGLES, 0, 3);
    SceneSummary summary;
    glReadPixels(0, 0, 17, 1, GL_RGBA, GL_UNSIGNED_BYTE, summary.data());
    checkGl("Reading the scene histogram");
    return summary;
}

void MovieRenderer::capture(Clock::time_point now) {
    if (!acquiring) {
        const auto status = AImageReader_acquireLatestImageAsync(reader, &acquiring, &acquireFence);
        if (status == AMEDIA_IMGREADER_NO_BUFFER_AVAILABLE) return;
        require(status == AMEDIA_OK && acquiring, "Cannot acquire the decoder image");
    }
    if (acquireFence >= 0) {
        pollfd fence{acquireFence, POLLIN, 0};
        const int ready = poll(&fence, 1, 0);
        if (ready == 0 || (ready < 0 && errno == EINTR)) return;
        require(ready > 0 && (fence.revents & POLLIN) && !(fence.revents & (POLLERR | POLLNVAL)),
                "The decoder acquire fence failed");
        close(acquireFence);
        acquireFence = -1;
    }
    AImage* raw = acquiring;
    acquiring = nullptr;
    MovieImage image;
    image.owner.reset(raw);
    int64_t stamp;
    require(AImage_getTimestamp(raw, &stamp) == AMEDIA_OK && AImage_getHardwareBuffer(raw, &image.buffer) == AMEDIA_OK &&
            image.buffer && AImage_getCropRect(raw, &image.crop) == AMEDIA_OK, "Missing decoder image metadata");
    AHardwareBuffer_Desc desc{};
    AHardwareBuffer_describe(image.buffer, &desc);
    const auto& crop = image.crop;
    require(desc.layers == 1 && (desc.usage & AHARDWAREBUFFER_USAGE_GPU_SAMPLED_IMAGE) &&
            !(desc.usage & AHARDWAREBUFFER_USAGE_PROTECTED_CONTENT), "Depth playback needs an unprotected sampled decoder image");
    require(crop.left >= 0 && crop.top >= 0 && crop.right - crop.left == width && crop.bottom - crop.top == height &&
            unsigned(crop.right) <= desc.width && unsigned(crop.bottom) <= desc.height, "The visible decoder dimensions changed");
    using GetDataspace = media_status_t (*)(const AImage*, int32_t*);
    static auto getDataspace = reinterpret_cast<GetDataspace>(dlsym(RTLD_DEFAULT, "AImage_getDataSpace"));
    if (getDataspace) getDataspace(raw, &image.dataspace);
    int transfer = image.dataspace & ADATASPACE_TRANSFER_MASK;
    require(transfer != ADATASPACE_TRANSFER_ST2084 && transfer != ADATASPACE_TRANSFER_HLG, "Depth playback requires SDR input");

    Picture& picture = pictures[nextPicture];
    nextPicture ^= 1;
    targetTexture(picture.texture, width, height);
    glUseProgram(captureProgram);
    glActiveTexture(GL_TEXTURE0);
    glGenTextures(1, &externalTexture);
    importTexture(display, image.buffer, GL_TEXTURE_EXTERNAL_OES, externalTexture, GL_LINEAR);
    glUniform1i(glGetUniformLocation(captureProgram, "image"), 0);
    glUniform4f(glGetUniformLocation(captureProgram, "crop"), float(crop.left) / desc.width, float(crop.top) / desc.height,
                float(width) / desc.width, float(height) / desc.height);
    glDrawArrays(GL_TRIANGLES, 0, 3);
    // Retire the EGL sibling in this submission. Rebinding it on a later
    // frame can race the Vulkan import or a recycled MediaCodec buffer.
    glDeleteTextures(1, &externalTexture);
    externalTexture = 0;
    // The following readback completes the sampling before transferring ownership.
    auto signature = summarize(picture.texture);
    const int64_t pts = stamp / 1000;
    const auto discontinuities = scene.discontinuities;
    if (scene.observe(pts, period, signature)) {
        // Reset depth immediately, but the last submitted pair is still on the
        // swapchain. Withdrawing it before the next deadline flashes the room
        // through the film. Only a seek invalidates queued source pictures.
        if (scene.discontinuities != discontinuities) {
            for (auto& slot : pictures) slot.pts.reset();
            timelineRestart = true;
        }
        mapsChanged = false;
        shownDepth.reset();
    }
    picture.pts = pts;
    picture.due = now + std::chrono::microseconds(period);
    ++captured;
    pendingRequest = scene.maps.request(pts);
    pendingImage = std::move(image);
}

void MovieRenderer::collect() {
    const auto ready = worker.take();
    if (!ready) return;
    ++completed;
    inferenceMs += ready->milliseconds;
    maxInferenceMs = std::max(maxInferenceMs, ready->milliseconds);
    const auto request = ready->request;
    if (!scene.maps.current(request) || (!timelineRestart && shownPts && request.ptsUs < *shownPts - 2 * period)) {
        ++discarded;
        return;
    }
    // The acquired Android swapchain image can be a different allocation on each frame.
    glActiveTexture(GL_TEXTURE0);
    glGenTextures(1, &rawTexture);
    importTexture(display, worker.resultBuffer(), GL_TEXTURE_2D, rawTexture, GL_NEAREST);
    sampleGrid(rawTexture, sampleTexture);
    DepthSamples samples;
    glReadPixels(0, 0, 16, 9, GL_RGBA, GL_UNSIGNED_BYTE, samples.data());
    checkGl("Sampling the inverse-depth range");
    const auto previous = scene.maps.at(request.ptsUs, 2 * period);
    if (!previous.map) scene.low = scene.high = 0;
    if (!scene.normalize(samples)) {
        glDeleteTextures(1, &rawTexture);
        rawTexture = 0;
        return;
    }
    GLuint texture = depthTextures[nextMap];
    nextMap ^= 1;
    targetTexture(texture, worker.depthWidth(), worker.depthHeight());
    glUseProgram(normalizeProgram);
    bindTexture(normalizeProgram, "packedDepth", 0, rawTexture);
    bindTexture(normalizeProgram, "previousDepth", 1, previous.map ? previous.map : depthTextures[nextMap]);
    glUniform2f(glGetUniformLocation(normalizeProgram, "depthRange"), scene.low, scene.high);
    glUniform1i(glGetUniformLocation(normalizeProgram, "hasHistory"), previous.map != 0);
    glDrawArrays(GL_TRIANGLES, 0, 3);
    glDeleteTextures(1, &rawTexture);
    rawTexture = 0;
    glFinish(); // Vulkan may overwrite the shared allocation on the next submission.
    checkGl("Normalizing the inverse-depth texture");
    mapsChanged = scene.maps.complete(request, texture);
}

void MovieRenderer::draw(const Picture& picture) {
    auto before = scene.maps.at(*picture.pts, 2 * period);
    if (!enabled) before = {};
    auto after = before.map ? scene.maps.after(*picture.pts, 2 * period) : decltype(before){};
    float blend = before.map && after.map ? float(*picture.pts - before.ptsUs) / float(after.ptsUs - before.ptsUs) : 0.0f;
    require(eglMakeCurrent(display, window, window, context), "Cannot bind the depth output surface");
    glBindFramebuffer(GL_FRAMEBUFFER, 0);
    glUseProgram(dibrProgram);
    bindTexture(dibrProgram, "picture", 0, picture.texture);
    bindTexture(dibrProgram, "earlier", 1, before.map ? before.map : depthTextures[0]);
    bindTexture(dibrProgram, "later", 2, after.map ? after.map : (before.map ? before.map : depthTextures[0]));
    glUniform1f(glGetUniformLocation(dibrProgram, "temporalMix"), blend);
    float amount = before.map ? strength : 0.0f;
    for (int eye = 0; eye < 2; ++eye) {
        glViewport(eye * width, 0, width, height);
        glUniform1f(glGetUniformLocation(dibrProgram, "eyeStrength"), eye == 0 ? amount : -amount);
        glDrawArrays(GL_TRIANGLES, 0, 3);
    }
    checkGl("Synthesizing stereo views");
    require(eglSwapBuffers(display, window), "Cannot queue the depth views for OpenXR");
    if (timelineRestart || shownPts != picture.pts) {
        timespec queued;
        clock_gettime(CLOCK_MONOTONIC, &queued);
        pictureQueuedNs = int64_t(queued.tv_sec) * 1000000000 + queued.tv_nsec;
    }
    require(eglMakeCurrent(display, previousDraw, previousRead, context), "Cannot restore the headset EGL surface");
    ++draws;
    const double delivery = period / 1000.0 + std::chrono::duration<double, std::milli>(Clock::now() - picture.due).count();
    deliveryMs += delivery;
    maxDeliveryMs = std::max(maxDeliveryMs, delivery);
    if (!before.map) ++mono;
    else maxMapAge = std::max(maxMapAge, *picture.pts - before.ptsUs);
    shownPts = picture.pts;
    timelineRestart = false;
    shownDepth = before.map ? std::optional<int64_t>(before.ptsUs) : std::nullopt;
    mapsChanged = false;
}

bool MovieRenderer::present(bool depthActive) {
    const auto now = Clock::now();
    const bool toggled = depthActive != enabled;
    enabled = depthActive;
    collect();
    capture(now);
    if (enabled && pendingImage && worker.submit(pendingRequest, std::move(*pendingImage))) {
        pendingImage.reset();
        ++submitted;
    }
    const Picture* latest = nullptr;
    for (const auto& picture : pictures) {
        if (picture.pts && picture.due <= Clock::now() && (!latest || *picture.pts > *latest->pts)) latest = &picture;
    }
    if (latest) {
        // A map for the incoming shot must not redraw an outgoing picture.
        const bool update = toggled || (enabled && mapsChanged && scene.maps.at(*latest->pts, 2 * period).map);
        if (timelineRestart || !shownPts || *latest->pts > *shownPts || (*latest->pts == *shownPts && update))
            draw(*latest);
    }
    renderMs += std::chrono::duration<double, std::milli>(Clock::now() - now).count();
    return shownPts.has_value();
}

std::string MovieRenderer::diagnostics() const {
    std::ostringstream json;
    json.precision(15);
    json << "{\"captured\":" << captured << ",\"submitted\":" << submitted << ",\"completed\":" << completed
         << ",\"cuts\":" << scene.cuts << ",\"discontinuities\":" << scene.discontinuities
         << ",\"inverseDepthLow\":" << scene.low << ",\"inverseDepthHigh\":" << scene.high
         << ",\"depthActive\":" << (enabled && strength != 0.0f ? "true" : "false")
         << ",\"lateResults\":" << discarded << ",\"eyePairs\":" << draws
         << ",\"monoPairs\":" << mono << ",\"periodUs\":" << period << ",\"maxDepthAgeUs\":" << maxMapAge
         << ",\"picturePtsUs\":" << (shownPts ? std::to_string(*shownPts) : "null")
         << ",\"depthPtsUs\":" << (shownDepth ? std::to_string(*shownDepth) : "null")
         << ",\"pictureQueuedNs\":" << pictureQueuedNs << ",\"totalInferenceMs\":" << inferenceMs
         << ",\"maxInferenceMs\":" << maxInferenceMs << ",\"totalPresentationThreadMs\":" << renderMs
         << ",\"totalDeliveryMs\":" << deliveryMs << ",\"maxDeliveryMs\":" << maxDeliveryMs << '}';
    return json.str();
}

MovieRenderer::~MovieRenderer() {
    if (acquiring) AImage_deleteAsync(acquiring, acquireFence);
    pendingImage.reset();
    worker.drain();
    if (context != EGL_NO_CONTEXT) {
        eglMakeCurrent(display, previousDraw, previousRead, context);
        glBindFramebuffer(GL_FRAMEBUFFER, 0);
        glDeleteFramebuffers(1, &framebuffer);
        glDeleteTextures(1, &externalTexture);
        glDeleteTextures(1, &rawTexture);
        glDeleteTextures(1, &sampleTexture);
        glDeleteTextures(1, &summaryTexture);
        glDeleteTextures(2, colorGrids.data());
        glDeleteTextures(2, depthTextures.data());
        for (const auto& picture : pictures) glDeleteTextures(1, &picture.texture);
        for (GLuint id : {captureProgram, sampleProgram, sceneProgram, normalizeProgram, dibrProgram}) glDeleteProgram(id);
    }
    if (window) eglDestroySurface(display, window);
    if (reader) AImageReader_delete(reader);
    __android_log_print(ANDROID_LOG_INFO, "MMSpatialDepth",
        "Captured %llu, submitted %llu, completed %llu, cuts %llu, discarded %llu, eye pairs %llu (mono %llu), "
        "max map age %lld us, nominal delay %d us, mean/max capture-to-swap %.2f/%.2f ms, "
        "mean import/inference/transfer %.2f ms, presentation thread total %.2f ms",
        (unsigned long long)captured, (unsigned long long)submitted, (unsigned long long)completed,
        (unsigned long long)scene.cuts, (unsigned long long)discarded, (unsigned long long)draws, (unsigned long long)mono,
        (long long)maxMapAge, period, draws ? deliveryMs / draws : 0.0, maxDeliveryMs,
        completed ? inferenceMs / completed : 0.0, renderMs);
}
}
