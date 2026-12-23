// SPDX-License-Identifier: GPL-3.0-or-later
#include "layers.h"
#include "actions.h"
#include <jni.h>

// Keep a trigger held over the caption canvas while the other hand presses Play.
// Return the actual ray coordinates and event bits delivered to QuestControls.
JNIEXPORT jfloatArray JNICALL Java_dev_mediamanager_playback_QuestControlsCheck_buttonFrames(
    JNIEnv *env, jclass type, jint hand, jboolean lost)
{
    (void)type;
    XrCompositionLayerQuad panel;
    if ((hand != 0 && hand != 1) ||
        !mm_control_layer(&panel, (XrSpace)(uintptr_t)1, (XrSwapchain)(uintptr_t)2, 1, 2, 2)) return NULL;
    struct mm_pointer rays[2] = {0};
    rays[1 - hand] = (struct mm_pointer){.pose.orientation.w = 1, .tracked = true, .held = true};
    rays[hand] = (struct mm_pointer){.pose = {.orientation.w = 1, .position.y = -0.925f}, .tracked = true};
    int capture = 0;
    jfloat events[12];
    for (int i = 0; i < 4; ++i) {
        rays[1 - hand].pressed = i == 0;
        rays[hand].pressed = i == 1;
        rays[hand].held = i == 1 || i == 2;
        rays[hand].tracked = !(lost && i == 2);
        rays[hand].released = i == 3;
        XrVector2f point;
        events[3 * i] = (jfloat)mm_panel_pointer(&panel, rays, &capture, &point);
        events[3 * i + 1] = point.x;
        events[3 * i + 2] = point.y;
    }
    if (capture) return NULL;
    jfloatArray result = (*env)->NewFloatArray(env, 12);
    if (result) (*env)->SetFloatArrayRegion(env, result, 0, 12, events);
    return result;
}

// Export only the per-eye subimages that the production frame builder submits.
// The emulator has an Android buffer queue and a GLES driver, but no XR runtime.
JNIEXPORT jintArray JNICALL Java_dev_mediamanager_playback_EyeLayerTest_rectangles(
    JNIEnv *env, jclass type, jint width, jint height, jint packing, jint projection, jboolean swap)
{
    (void)type;
    struct mm_movie_layout layout = {
        .width = width, .height = height, .pixel_aspect = 1, .packing = packing, .projection = projection,
        .width_metres = 2.4f, .distance_metres = 2, .arc_degrees = 70, .lens_degrees = 180
    };
    float distance = 0;
    if (swap && !mm_adjust_movie(&layout, &distance, true, true, (XrVector2f){0}, (XrVector2f){0}, false, 11111111))
        return NULL;
    struct mm_movie_layers layers;
    const XrCompositionLayerBaseHeader *frame[4];
    if (!mm_movie_layers(&layers, XR_NULL_HANDLE, XR_NULL_HANDLE, &layout, true) ||
        mm_frame_layers(&layers, NULL, NULL, true, frame) != 2) return NULL;
    jint result[8] = {0};
    for (int i = 0; i < 2; i++) {
        XrRect2Di rect;
        XrEyeVisibility eye;
        if (projection == MM_FLAT) {
            if (frame[i]->type != XR_TYPE_COMPOSITION_LAYER_QUAD) return NULL;
            const XrCompositionLayerQuad *quad = (const XrCompositionLayerQuad *)frame[i];
            rect = quad->subImage.imageRect;
            eye = quad->eyeVisibility;
        } else if (projection == MM_CYLINDER) {
            if (frame[i]->type != XR_TYPE_COMPOSITION_LAYER_CYLINDER_KHR) return NULL;
            const XrCompositionLayerCylinderKHR *cylinder = (const XrCompositionLayerCylinderKHR *)frame[i];
            rect = cylinder->subImage.imageRect;
            eye = cylinder->eyeVisibility;
        } else {
            if (frame[i]->type != XR_TYPE_COMPOSITION_LAYER_EQUIRECT2_KHR) return NULL;
            const XrCompositionLayerEquirect2KHR *sphere = (const XrCompositionLayerEquirect2KHR *)frame[i];
            rect = sphere->subImage.imageRect;
            eye = sphere->eyeVisibility;
        }
        int base = eye == XR_EYE_VISIBILITY_LEFT ? 0 : 4;
        if ((eye != XR_EYE_VISIBILITY_LEFT && eye != XR_EYE_VISIBILITY_RIGHT) || result[base + 2] ||
            rect.offset.x < 0 || rect.offset.y < 0 || rect.extent.width <= 0 || rect.extent.height <= 0 ||
            rect.extent.width > width - rect.offset.x || rect.extent.height > height - rect.offset.y) return NULL;
        result[base] = rect.offset.x;
        result[base + 1] = rect.offset.y;
        result[base + 2] = rect.extent.width;
        result[base + 3] = rect.extent.height;
    }
    jintArray output = (*env)->NewIntArray(env, 8);
    if (output) (*env)->SetIntArrayRegion(env, output, 0, 8, result);
    return output;
}
