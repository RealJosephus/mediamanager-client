#include <jni.h>
#include <inttypes.h>
#include <stdbool.h>
#include <stdio.h>
#include <string.h>
#include <libavcodec/jni.h>
#include <mpv/client.h>

static void failure(JNIEnv *env, const char *message)
{
    if (!(*env)->ExceptionCheck(env))
        (*env)->ThrowNew(env, (*env)->FindClass(env, "java/lang/IllegalStateException"), message);
}

static bool checked(JNIEnv *env, int result, const char *operation)
{
    if (result >= 0) return true;
    char message[200];
    snprintf(message, sizeof(message), "%s: %s", operation, mpv_error_string(result));
    failure(env, message);
    return false;
}

static bool matches(mpv_handle *player, const char *name, const char *expected)
{
    char *value = mpv_get_property_string(player, name);
    bool ok = value && !strcmp(value, expected);
    mpv_free(value);
    return ok;
}

// Use the packaged libmpv directly. No application track selection APIs or
// test-only options in the production player are needed for this renderer test.
JNIEXPORT void JNICALL Java_dev_mediamanager_playback_DualSubtitleActivity_render(
    JNIEnv *env, jobject activity, jobject picture, jobject captions, jstring movie, jboolean gpu)
{
    JavaVM *vm = NULL;
    if ((*env)->GetJavaVM(env, &vm) != JNI_OK || av_jni_set_java_vm(vm, NULL) < 0) {
        failure(env, "Cannot register Android VM");
        return;
    }
    jclass type = (*env)->GetObjectClass(env, activity);
    jmethodID inspect = (*env)->GetMethodID(env, type, "expectFrame", "(I)V");
    if (!inspect) return;
    jobject video = (*env)->NewGlobalRef(env, picture);
    jobject subtitles = (*env)->NewGlobalRef(env, captions);
    mpv_handle *player = mpv_create();
    if (!video || !subtitles || !player) {
        failure(env, "Cannot create subtitle test player");
        goto done;
    }
    char wid[32], overlay[32];
    snprintf(wid, sizeof(wid), "%" PRId64, (int64_t)(intptr_t)video);
    snprintf(overlay, sizeof(overlay), "%" PRId64, (int64_t)(intptr_t)subtitles);
    const char *vo = gpu ? "gpu-next" : "mediacodec_embed";
    // Exercise both orders. The default secondary override would strip the
    // ASS vector drawing or relocate the PGS bitmap to the top of the frame.
    const char *primary = gpu ? "2" : "1", *secondary = gpu ? "1" : "2";
    const char *options[][2] = {
        {"config", "no"}, {"wid", wid}, {"vo", vo}, {"gpu-context", "android"}, {"gpu-sw", "yes"},
        {"hwdec", gpu ? "auto-safe" : "mediacodec"}, {"ao", "null"}, {"pause", "yes"},
        {"android-subtitle-wid", overlay}, {"android-subtitle-size", "512x288"},
        {"osd-level", "0"}, {"sub-auto", "no"}, {"sid", primary}, {"secondary-sid", secondary},
        {"secondary-sub-ass-override", "no"},
    };
    for (size_t i = 0; i < sizeof(options) / sizeof(*options); ++i) {
        if (!checked(env, mpv_set_option_string(player, options[i][0], options[i][1]), options[i][0])) goto done;
    }
    if (!checked(env, mpv_initialize(player), "initialize")) goto done;
    const char *path = (*env)->GetStringUTFChars(env, movie, NULL);
    if (!path) goto done;
    int result = mpv_command(player, (const char *[]){ "loadfile", path, NULL });
    (*env)->ReleaseStringUTFChars(env, movie, path);
    if (!checked(env, result, "loadfile")) goto done;

    // Keep both tracks selected. A visibility change must replace the last
    // submitted overlay even when playback is paused on the very same frame.
    const struct { const char *key, *value; jint mask; } steps[] = {
        {NULL, NULL, 3}, {"secondary-sub-visibility", "no", gpu ? 2 : 1}, {"sub-visibility", "no", 0},
        {"secondary-sub-visibility", "yes", gpu ? 1 : 2}, {"sub-visibility", "yes", 3},
    };
    for (size_t i = 0; i < sizeof(steps) / sizeof(*steps); ++i) {
        if (steps[i].key && !checked(env, mpv_command(player, (const char *[]){
                "set", steps[i].key, steps[i].value, NULL }), steps[i].key)) goto done;
        (*env)->CallVoidMethod(env, activity, inspect, steps[i].mask);
        if ((*env)->ExceptionCheck(env)) goto done;
        if (!matches(player, "current-vo", vo) || !matches(player, "pause", "yes") ||
            !matches(player, "sid", primary) || !matches(player, "secondary-sid", secondary)) {
            failure(env, "Unexpected renderer, transport or selected subtitle pair");
            goto done;
        }
    }

    // Two independently demuxed PGS streams have identical coordinates and
    // palettes. Position changes alone must invalidate the cached overlay.
    const char *pair[][3] = {
        {"set", "sub-layout", "original"}, {"set", gpu ? "secondary-sid" : "sid", "3"},
        {"seek", "0.125", "absolute+exact"},
    };
    for (size_t i = 0; i < sizeof(pair) / sizeof(*pair); ++i) {
        if (!checked(env, mpv_command(player, (const char *[]){
                pair[i][0], pair[i][1], pair[i][2], NULL }), pair[i][1])) goto done;
    }
    const struct { const char *mode; jint mask; } layouts[] = {
        {NULL, 4}, {"auto", 5}, {"split", 6}, {"bar", 7}, {"auto", 5},
    };
    for (size_t i = 0; i < sizeof(layouts) / sizeof(*layouts); ++i) {
        if (layouts[i].mode && !checked(env, mpv_command(player, (const char *[]){
                "set", "sub-layout", layouts[i].mode, NULL }), layouts[i].mode)) goto done;
        const char *overlap = layouts[i].mask == 4 ? "yes" : "no";
        for (int n = 0; n < 300 && !matches(player, "sub-layout-collision", overlap); n++)
            mpv_wait_event(player, 0.01);
        (*env)->CallVoidMethod(env, activity, inspect, layouts[i].mask);
        if ((*env)->ExceptionCheck(env)) goto done;
        if (!matches(player, "current-vo", vo) || !matches(player, "pause", "yes") ||
            !matches(player, "sid", gpu ? "2" : "3") || !matches(player, "secondary-sid", gpu ? "3" : "2") ||
            !matches(player, "sub-layout-collision", overlap)) {
            failure(env, "The selected PGS planes or collision status do not match the overlay");
            goto done;
        }
    }
    if (!checked(env, mpv_command(player, (const char *[]){
            "set", "secondary-sid", "no", NULL }), "detach secondary")) goto done;
    (*env)->CallVoidMethod(env, activity, inspect, 2);
done:
    if (player) mpv_terminate_destroy(player);
    if (subtitles) (*env)->DeleteGlobalRef(env, subtitles);
    if (video) (*env)->DeleteGlobalRef(env, video);
}
