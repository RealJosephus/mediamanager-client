#include "../../../../cpp/DanmakuVM.h"
#include <jni.h>

using mediamanager::DanmakuVM;
static std::string bytes(JNIEnv *env, jbyteArray input) {
    std::string result(env->GetArrayLength(input), '\0');
    env->GetByteArrayRegion(input, 0, result.size(), reinterpret_cast<jbyte *>(result.data()));
    return result;
}

extern "C" JNIEXPORT jlong JNICALL
Java_dev_mediamanager_tv_playback_CommentRuntime_create(JNIEnv *env, jobject, jbyteArray code) {
    try { return reinterpret_cast<jlong>(new DanmakuVM(bytes(env, code))); }
    catch (const std::exception &) {
        env->ThrowNew(env->FindClass("java/lang/IllegalStateException"), "Cannot start comment plugin");
        return 0;
    }
}

extern "C" JNIEXPORT jbyteArray JNICALL
Java_dev_mediamanager_tv_playback_CommentRuntime_dispatch(JNIEnv *env, jobject, jlong handle, jbyteArray message) {
    try {
        auto result = reinterpret_cast<DanmakuVM *>(handle)->exchange(bytes(env, message));
        auto array = env->NewByteArray(result.size());
        if (array) env->SetByteArrayRegion(array, 0, result.size(), reinterpret_cast<const jbyte *>(result.data()));
        return array;
    } catch (const std::exception &) {
        env->ThrowNew(env->FindClass("java/lang/IllegalStateException"), "Comment plugin failed");
        return nullptr;
    }
}

extern "C" JNIEXPORT void JNICALL
Java_dev_mediamanager_tv_playback_CommentRuntime_destroy(JNIEnv *, jobject, jlong handle) {
    delete reinterpret_cast<DanmakuVM *>(handle);
}
