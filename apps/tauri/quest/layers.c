#include "layers.h"
#include <stddef.h>

uint32_t mm_frame_layers(const struct mm_movie_layers *movie, const XrCompositionLayerPassthroughFB *room,
                         bool visible, const XrCompositionLayerBaseHeader *out[3])
{
    if (!visible) return 0;
    uint32_t count = 0;
    if (room && room->layerHandle) out[count++] = (const XrCompositionLayerBaseHeader *)room;
    for (uint32_t i = 0; i < movie->count; i++) out[count++] = movie->layers[i];
    return count;
}

bool mm_movie_layers(struct mm_movie_layers *out, XrSpace space, XrSwapchain chain,
                     const struct mm_movie_layout *layout, bool sharpen)
{
    const float pi = 3.14159265358979323846f;
    *out = (struct mm_movie_layers){0};
    int width = layout->width, height = layout->height;
    enum mm_projection projection = layout->projection;
    enum mm_packing packing = layout->packing;
    if (width <= 0 || height <= 0 || projection < MM_FLAT || projection > MM_360 ||
        packing < MM_MONO || packing > MM_HALF_TAB)
        return false;
    if (!(layout->width_metres >= 0.6f && layout->width_metres <= 6.0f &&
          layout->distance_metres >= 0.5f && layout->distance_metres <= 6.0f &&
          layout->arc_degrees >= 20.0f && layout->arc_degrees <= 160.0f))
        return false;
    bool sbs = packing == MM_FULL_SBS || packing == MM_HALF_SBS;
    bool tab = packing == MM_FULL_TAB || packing == MM_HALF_TAB;
    if ((sbs && width % 2) || (tab && height % 2))
        return false;
    int eye_width = sbs ? width / 2 : width;
    int eye_height = tab ? height / 2 : height;
    float aspect = (float)eye_width / eye_height;
    if (packing == MM_HALF_SBS) aspect *= 2;
    if (packing == MM_HALF_TAB) aspect /= 2;
    out->count = packing == MM_MONO ? 1 : 2;
    out->quality = (XrCompositionLayerSettingsFB){
        .type = XR_TYPE_COMPOSITION_LAYER_SETTINGS_FB,
        .layerFlags = XR_COMPOSITION_LAYER_SETTINGS_QUALITY_SUPER_SAMPLING_BIT_FB |
                      XR_COMPOSITION_LAYER_SETTINGS_QUALITY_SHARPENING_BIT_FB,
    };
    const void *next = sharpen ? &out->quality : NULL;
    for (uint32_t i = 0; i < out->count; i++) {
        int source_eye = layout->swap_eyes ? 1 - (int)i : (int)i;
        XrEyeVisibility eye = out->count == 1 ? XR_EYE_VISIBILITY_BOTH :
                              (i == 0 ? XR_EYE_VISIBILITY_LEFT : XR_EYE_VISIBILITY_RIGHT);
        XrSwapchainSubImage image = {.swapchain = chain, .imageRect = {
            .offset = {sbs ? source_eye * eye_width : 0, tab ? source_eye * eye_height : 0},
            .extent = {eye_width, eye_height},
        }};
        XrPosef pose = {.orientation.w = 1.0f};
        if (projection == MM_FLAT) {
            pose.position.z = -layout->distance_metres;
            out->eyes[i].quad = (XrCompositionLayerQuad){.type = XR_TYPE_COMPOSITION_LAYER_QUAD, .next = next,
                .space = space, .eyeVisibility = eye, .subImage = image, .pose = pose,
                .size = {layout->width_metres, layout->width_metres / aspect}};
        } else if (projection == MM_CYLINDER) {
            float angle = layout->arc_degrees * pi / 180.0f;
            float radius = layout->width_metres / angle;
            pose.position.z = radius - layout->distance_metres;
            out->eyes[i].cylinder = (XrCompositionLayerCylinderKHR){.type = XR_TYPE_COMPOSITION_LAYER_CYLINDER_KHR,
                .next = next, .space = space, .eyeVisibility = eye, .subImage = image, .pose = pose,
                .radius = radius, .centralAngle = angle, .aspectRatio = aspect};
        } else {
            out->eyes[i].sphere = (XrCompositionLayerEquirect2KHR){.type = XR_TYPE_COMPOSITION_LAYER_EQUIRECT2_KHR,
                .next = next, .space = space, .eyeVisibility = eye, .subImage = image, .pose = pose, .radius = 0.0f,
                .centralHorizontalAngle = projection == MM_180 ? pi : 2 * pi,
                .upperVerticalAngle = pi / 2, .lowerVerticalAngle = -pi / 2};
        }
        out->layers[i] = (const XrCompositionLayerBaseHeader *)&out->eyes[i];
    }
    return true;
}
