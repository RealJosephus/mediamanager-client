// SPDX-License-Identifier: GPL-3.0-or-later
#include "movie-renderer.h"
#include <android/asset_manager.h>
#include <android/asset_manager_jni.h>
#include <android/native_window_jni.h>
#include <jni.h>
#include <stdexcept>
#include <string>

namespace {
using namespace spatial_depth;

struct Runtime {
    Runtime() {
        if (ncnn::create_gpu_instance() != 0) throw std::runtime_error("Cannot initialize the Vulkan depth runtime");
    }
    ~Runtime() {
        model.reset();
        ncnn::destroy_gpu_instance();
    }
    std::unique_ptr<MovieInference> model;
};

std::string shaderText(AAssetManager* assets, const std::string& name) {
    if (!assets) throw std::runtime_error("Missing depth assets");
    std::unique_ptr<AAsset, decltype(&AAsset_close)> asset(AAssetManager_open(assets, name.c_str(), AASSET_MODE_BUFFER), AAsset_close);
    if (!asset || !AAsset_getBuffer(asset.get())) throw std::runtime_error("Missing depth shader: " + name);
    return {static_cast<const char*>(AAsset_getBuffer(asset.get())), size_t(AAsset_getLength(asset.get()))};
}

std::string value(JNIEnv* env, jstring string) {
    if (!string) throw std::runtime_error("Missing depth model metadata");
    const char* text = env->GetStringUTFChars(string, nullptr);
    if (!text) throw std::bad_alloc();
    std::string result(text);
    env->ReleaseStringUTFChars(string, text);
    return result;
}

template<typename F>
auto checked(JNIEnv* env, F operation) -> decltype(operation()) {
    try { return operation(); }
    catch (const std::exception& e) {
        if (!env->ExceptionCheck()) env->ThrowNew(env->FindClass("java/lang/IllegalStateException"), e.what());
        return {};
    }
}
}

extern "C" JNIEXPORT jlong JNICALL Java_dev_mediamanager_playback_QuestDepth_openModel(
    JNIEnv* env, jclass, jstring graph, jstring weights, jstring input, jstring output, jint width, jint height,
    jobject assets, jstring preprocess, jint standard, jint range) {
    return checked(env, [&]() {
        auto runtime = std::make_unique<Runtime>();
        int index = ncnn::get_default_gpu_index();
        auto* gpu = index < 0 ? nullptr : ncnn::get_gpu_device(index);
        if (!gpu) throw std::runtime_error("No Vulkan GPU for depth playback");
        runtime->model = std::make_unique<spatial_depth::MovieInference>(*gpu, value(env, graph).c_str(), value(env, weights).c_str(),
            value(env, input).c_str(), value(env, output).c_str(), width, height,
            shaderText(AAssetManager_fromJava(env, assets), value(env, preprocess)), standard, range);
        return reinterpret_cast<jlong>(runtime.release());
    });
}
extern "C" JNIEXPORT void JNICALL Java_dev_mediamanager_playback_QuestDepth_closeModel(JNIEnv*, jclass, jlong runtime) {
    delete reinterpret_cast<Runtime*>(runtime);
}
extern "C" JNIEXPORT jlong JNICALL Java_dev_mediamanager_playback_QuestDepth_openRenderer(
    JNIEnv* env, jclass, jlong runtime, jobject assets, jstring scene, jstring normalize, jstring dibr,
    jobject target, jint width, jint height, jint period, jfloat strength, jboolean compositor) {
    return checked(env, [&]() {
        auto* manager = AAssetManager_fromJava(env, assets);
        std::unique_ptr<ANativeWindow, decltype(&ANativeWindow_release)> window(ANativeWindow_fromSurface(env, target), ANativeWindow_release);
        if (!runtime || !manager || !window) throw std::runtime_error("Missing headset depth output");
        auto renderer = std::make_unique<spatial_depth::MovieRenderer>(*reinterpret_cast<Runtime*>(runtime)->model,
                                                                  width, height, period, strength);
        renderer->open(window.get(), shaderText(manager, value(env, scene)).c_str(),
                       shaderText(manager, value(env, normalize)).c_str(), shaderText(manager, value(env, dibr)).c_str(), compositor);
        return reinterpret_cast<jlong>(renderer.release());
    });
}
extern "C" JNIEXPORT jobject JNICALL Java_dev_mediamanager_playback_QuestDepth_inputSurface(JNIEnv* env, jclass, jlong renderer) {
    return checked(env, [&]() {
        return ANativeWindow_toSurface(env, reinterpret_cast<spatial_depth::MovieRenderer*>(renderer)->inputWindow());
    });
}
extern "C" JNIEXPORT jboolean JNICALL Java_dev_mediamanager_playback_QuestDepth_present(JNIEnv* env, jclass, jlong renderer, jboolean active) {
    return checked(env, [&]() { return reinterpret_cast<spatial_depth::MovieRenderer*>(renderer)->present(active); });
}
extern "C" JNIEXPORT jstring JNICALL Java_dev_mediamanager_playback_QuestDepth_diagnostics(JNIEnv* env, jclass, jlong renderer) {
    return checked(env, [&]() {
        return env->NewStringUTF(reinterpret_cast<spatial_depth::MovieRenderer*>(renderer)->diagnostics().c_str());
    });
}
extern "C" JNIEXPORT void JNICALL Java_dev_mediamanager_playback_QuestDepth_closeRenderer(JNIEnv*, jclass, jlong renderer) {
    delete reinterpret_cast<spatial_depth::MovieRenderer*>(renderer);
}
