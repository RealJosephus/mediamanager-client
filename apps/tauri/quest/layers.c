#include "layers.h"
#include <math.h>
#include <stddef.h>

static bool move_axis(float *value, float axis, float step, float low, float high)
{
    if (!isfinite(axis) || fabsf(axis) <= 0.2f) return false;
    float speed = (fminf(fabsf(axis), 1.0f) - 0.2f) / 0.8f;
    float before = *value;
    *value = fminf(high, fmaxf(low, before + copysignf(speed * speed * step, axis)));
    return *value != before;
}

bool mm_adjust_movie(struct mm_movie_layout *layout, float *subtitle_distance, bool stereo,
                     bool swap, XrVector2f left, XrVector2f right, bool captions, XrDuration period)
{
    // Scale changes by the display period. A stalled frame cannot cause a large jump.
    bool changed = false;
    float dt = fminf(0.05f, fmaxf(0, period * 1e-9f));
    if (stereo && layout->packing != MM_MONO) {
        if (swap) {
            layout->swap_eyes = !layout->swap_eyes;
            changed = true;
        }
        changed |= move_axis(&layout->convergence_degrees, left.x, dt, -2, 2);
    }
    if (layout->projection == MM_CYLINDER)
        changed |= move_axis(&layout->arc_degrees, left.y, dt * 45, 20, 160);
    if (captions) {
        if (*subtitle_distance > 0) changed |= move_axis(subtitle_distance, right.y, dt, 0.5f, 6);
    } else if (layout->projection == MM_FLAT || layout->projection == MM_CYLINDER) {
        changed |= move_axis(&layout->width_metres, right.x, dt, 0.6f, 6);
        changed |= move_axis(&layout->distance_metres, right.y, dt, 0.5f, 6);
    }
    return changed;
}

bool mm_subtitle_layer(XrCompositionLayerQuad *out, XrSpace space, XrSwapchain chain,
                       int width, int height, float distance)
{
    if (!chain || width <= 0 || height <= 0 || !(distance >= 0.5f && distance <= 6.0f))
        return false;
    // Both eyes see one plane in world space. Keep the angular size constant as its depth changes.
    float span = 1.2f * distance;
    *out = (XrCompositionLayerQuad){.type = XR_TYPE_COMPOSITION_LAYER_QUAD,
        .layerFlags = XR_COMPOSITION_LAYER_BLEND_TEXTURE_SOURCE_ALPHA_BIT, .space = space,
        .eyeVisibility = XR_EYE_VISIBILITY_BOTH, .subImage = {.swapchain = chain, .imageRect.extent = {width, height}},
        .pose = {.orientation.w = 1, .position.z = -distance}, .size = {span, span * height / width}};
    return true;
}

uint32_t mm_frame_layers(const struct mm_movie_layers *movie, const XrCompositionLayerPassthroughFB *room,
                         const XrCompositionLayerQuad *subtitles, bool visible, const XrCompositionLayerBaseHeader *out[4])
{
    if (!visible) return 0;
    uint32_t count = 0;
    if (room && room->layerHandle) out[count++] = (const XrCompositionLayerBaseHeader *)room;
    for (uint32_t i = 0; i < movie->count; i++) out[count++] = movie->layers[i];
    if (subtitles) out[count++] = (const XrCompositionLayerBaseHeader *)subtitles;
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
    if (width <= 0 || height <= 0 || projection < MM_FLAT || projection > MM_CUBEMAP_1X6 ||
        packing < MM_MONO || packing > MM_HALF_TAB)
        return false;
    if (projection == MM_FISHEYE && !(layout->lens_degrees >= 180 && layout->lens_degrees <= 220)) return false;
    if (projection >= MM_180 &&
        !(fabsf(layout->projection_yaw) <= 180 && fabsf(layout->projection_pitch) <= 90 && fabsf(layout->projection_roll) <= 180))
        return false;
    if (!(layout->width_metres >= 0.6f && layout->width_metres <= 6.0f &&
          layout->distance_metres >= 0.5f && layout->distance_metres <= 6.0f &&
          layout->arc_degrees >= 20.0f && layout->arc_degrees <= 160.0f &&
          layout->convergence_degrees >= -2.0f && layout->convergence_degrees <= 2.0f))
        return false;
    bool sbs = packing == MM_FULL_SBS || packing == MM_HALF_SBS;
    bool tab = packing == MM_FULL_TAB || packing == MM_HALF_TAB;
    if ((sbs && width % 2) || (tab && height % 2))
        return false;
    int eye_width = sbs ? width / 2 : width;
    int eye_height = tab ? height / 2 : height;
    float aspect = (float)eye_width / eye_height * layout->pixel_aspect;
    if (packing == MM_HALF_SBS) aspect *= 2;
    if (packing == MM_HALF_TAB) aspect /= 2;
    if (!isfinite(aspect) || aspect <= 0 || !isfinite(layout->width_metres / aspect)) return false;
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
        // OpenGL ES swapchain imageRect origin is lower-left, so top-and-bottom left eye (top half) starts at y = eye_height.
        XrSwapchainSubImage image = {.swapchain = chain, .imageRect = {
            .offset = {sbs ? source_eye * eye_width : 0, tab ? (1 - source_eye) * eye_height : 0},
            .extent = {eye_width, eye_height},
        }};
        XrPosef pose = {.orientation.w = 1.0f};
        // Rotate each eye's entire image around the viewing origin. Eye order only selects the source rectangle.
        float yaw = out->count == 2 ? (i == 0 ? -1.0f : 1.0f) * layout->convergence_degrees * pi / 360.0f : 0.0f;
        if (yaw != 0.0f) {
            pose.orientation.y = sinf(yaw * 0.5f);
            pose.orientation.w = cosf(yaw * 0.5f);
        }
        // The caption plane spans 1.2 x 0.675 at unit distance. Keep both
        // eyes aligned and leave its bottom quarter clear even for tall movies.
        float span = layout->width_metres;
        if (layout->subtitle_bar && projection <= MM_CYLINDER) {
            span *= 0.75f;
            pose.position.y = fmaxf(0.125f * layout->width_metres / aspect,
                0.5f * span / aspect - 0.16875f * layout->distance_metres);
        }
        if (projection == MM_FLAT) {
            pose.position.x = -layout->distance_metres * sinf(yaw);
            pose.position.z = -layout->distance_metres * cosf(yaw);
            out->eyes[i].quad = (XrCompositionLayerQuad){.type = XR_TYPE_COMPOSITION_LAYER_QUAD, .next = next,
                .space = space, .eyeVisibility = eye, .subImage = image, .pose = pose,
                .size = {span, span / aspect}};
        } else if (projection == MM_CYLINDER) {
            float angle = layout->arc_degrees * pi / 180.0f;
            float radius = span / angle;
            pose.position.x = (radius - layout->distance_metres) * sinf(yaw);
            pose.position.z = (radius - layout->distance_metres) * cosf(yaw);
            out->eyes[i].cylinder = (XrCompositionLayerCylinderKHR){.type = XR_TYPE_COMPOSITION_LAYER_CYLINDER_KHR,
                .next = next, .space = space, .eyeVisibility = eye, .subImage = image, .pose = pose,
                .radius = radius, .centralAngle = angle, .aspectRatio = aspect};
        } else {
            // Container axes are described looking into the picture. OpenXR faces -Z with +Y up.
            float hy = (yaw - layout->projection_yaw * pi / 180) * 0.5f;
            float hx = layout->projection_pitch * pi / 360, hz = -layout->projection_roll * pi / 360;
            float sy = sinf(hy), cy = cosf(hy), sx = sinf(hx), cx = cosf(hx), sz = sinf(hz), cz = cosf(hz);
            pose.orientation = (XrQuaternionf){cy*sx*cz + sy*cx*sz, sy*cx*cz - cy*sx*sz,
                                               cy*cx*sz - sy*sx*cz, cy*cx*cz + sy*sx*sz};
            out->eyes[i].sphere = (XrCompositionLayerEquirect2KHR){.type = XR_TYPE_COMPOSITION_LAYER_EQUIRECT2_KHR,
                .next = next, .space = space, .eyeVisibility = eye, .subImage = image, .pose = pose, .radius = 0.0f,
                .centralHorizontalAngle = (projection == MM_180 || (projection == MM_FISHEYE && layout->lens_degrees == 180)) ? pi : 2 * pi,
                .upperVerticalAngle = pi / 2, .lowerVerticalAngle = -pi / 2};
        }
        out->layers[i] = (const XrCompositionLayerBaseHeader *)&out->eyes[i];
    }
    return true;
}

// Reserve a slot for each eye and for passthrough. When only one slot is left,
// the upper 16:9 region carries the transparent captions, at their own depth.
bool mm_combine_panel(uint32_t limit, uint32_t movie_layers, bool subtitles, bool room)
{
    return subtitles && movie_layers + (room ? 1u : 0u) + 2u > limit;
}

bool mm_control_layer(XrCompositionLayerQuad *out, XrSpace space, XrSwapchain chain, int scale,
                      float movie_distance, float shared_subtitle_distance)
{
    if (!space || !chain || scale < 1 || scale > 2 || !(movie_distance >= 0.5f && movie_distance <= 6.0f) ||
        (shared_subtitle_distance != 0 && !(shared_subtitle_distance >= 0.5f && shared_subtitle_distance <= 6.0f))) return false;
    bool shared = shared_subtitle_distance > 0;
    float distance = shared ? shared_subtitle_distance : fminf(1.35f, movie_distance * 0.94f);
    int height = MM_PANEL_HEIGHT + (shared ? MM_PANEL_CAPTIONS : 0);
    float unit = distance * 1.2f / MM_PANEL_WIDTH;
    // The top edge of the controls stays at the bottom of the nominal 16:9 subtitle canvas.
    float center = -0.5f * unit * (MM_PANEL_HEIGHT + (shared ? 0 : MM_PANEL_CAPTIONS));
    *out = (XrCompositionLayerQuad){.type = XR_TYPE_COMPOSITION_LAYER_QUAD,
        .layerFlags = XR_COMPOSITION_LAYER_BLEND_TEXTURE_SOURCE_ALPHA_BIT, .space = space,
        .eyeVisibility = XR_EYE_VISIBILITY_BOTH,
        .subImage = {.swapchain = chain, .imageRect.extent = {MM_PANEL_WIDTH * scale, height * scale}},
        .pose = {.orientation.w = 1, .position = {.y = center, .z = -distance}},
        .size = {unit * MM_PANEL_WIDTH, unit * height}};
    return true;
}

bool mm_panel_hit(const XrCompositionLayerQuad *panel, XrPosef aim, XrVector2f *point)
{
    // Both poses are in the recentered movie space. Aim points along local -Z.
    XrQuaternionf q = aim.orientation;
    float dz = 2 * (q.x * q.x + q.y * q.y) - 1;
    if (!(dz < -0.0001f) || !(panel->size.width > 0)) return false;
    float length = (panel->pose.position.z - aim.position.z) / dz;
    if (!(length > 0)) return false;
    float x = aim.position.x - 2 * length * (q.x * q.z + q.w * q.y);
    float y = aim.position.y - 2 * length * (q.y * q.z - q.w * q.x);
    float scale = MM_PANEL_WIDTH / panel->size.width;
    point->x = (x - panel->pose.position.x) * scale + MM_PANEL_WIDTH * 0.5f;
    point->y = (panel->pose.position.y - panel->size.height * 0.5f - y) * scale + MM_PANEL_HEIGHT;
    return point->x >= 0 && point->x <= MM_PANEL_WIDTH && point->y >= 0 && point->y <= MM_PANEL_HEIGHT;
}
