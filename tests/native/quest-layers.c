#include <assert.h>
#include <math.h>
#include "layers.h"

static bool compose(struct mm_movie_layers *out, XrSpace space, XrSwapchain chain,
                    int width, int height, enum mm_projection projection, enum mm_packing packing,
                    bool swap, bool sharpen)
{
    const struct mm_movie_layout layout = {.width = width, .height = height, .pixel_aspect = 1, .projection = projection, .packing = packing,
        .swap_eyes = swap, .width_metres = 2.4f, .distance_metres = 2.0f, .arc_degrees = 70.0f};
    return mm_movie_layers(out, space, chain, &layout, sharpen);
}

static void check_live_controls(void)
{
    struct mm_movie_layout layout = {.width = 3840, .height = 1080, .pixel_aspect = 1, .projection = MM_CYLINDER, .packing = MM_FULL_SBS,
        .width_metres = 2.4f, .distance_metres = 2, .arc_degrees = 70};
    const XrVector2f idle = {0.1f, -0.15f}, up = {1, 1}, down = {-1, -1};
    float distance = 2;
    assert(!mm_adjust_movie(&layout, &distance, true, false, idle, idle, false, 10000000));
    assert(mm_adjust_movie(&layout, &distance, true, true, idle, idle, false, 10000000));
    assert(layout.swap_eyes);
    for (int i = 0; i < 100; ++i)
        assert(mm_adjust_movie(&layout, &distance, true, false, up, up, false, 10000000));
    assert(fabsf(layout.width_metres - 3.4f) < 0.0001f && fabsf(layout.distance_metres - 3) < 0.0001f);
    assert(fabsf(layout.convergence_degrees - 1) < 0.0001f && fabsf(layout.arc_degrees - 115) < 0.001f);
    assert(distance == 2);
    struct mm_movie_layers layers;
    assert(mm_movie_layers(&layers, (XrSpace)(uintptr_t)1, (XrSwapchain)(uintptr_t)2, &layout, true));
    assert(layers.eyes[0].cylinder.subImage.imageRect.offset.x == 1920 &&
           layers.eyes[1].cylinder.subImage.imageRect.offset.x == 0);
    assert(layers.eyes[0].cylinder.pose.orientation.y < 0 && layers.eyes[1].cylinder.pose.orientation.y > 0);
    assert(mm_adjust_movie(&layout, &distance, true, false, idle, down, true, 5000000000LL));
    assert(fabsf(distance - 1.95f) < 0.0001f && fabsf(layout.distance_metres - 3) < 0.0001f);
    for (int i = 0; i < 200; ++i) {
        mm_adjust_movie(&layout, &distance, true, false, down, down, false, 50000000);
        mm_adjust_movie(&layout, &distance, true, false, idle, down, true, 50000000);
    }
    assert(distance == 0.5f && layout.distance_metres == 0.5f && layout.width_metres == 0.6f);
    assert(layout.convergence_degrees == -2 && layout.arc_degrees == 20);
    layout.projection = MM_360;
    assert(!mm_adjust_movie(&layout, &distance, false, true, up, up, false, 50000000));
    assert(layout.swap_eyes && layout.convergence_degrees == -2);
    layout.packing = MM_MONO;
    assert(!mm_adjust_movie(&layout, &distance, true, true, up, up, false, 50000000));
    assert(mm_adjust_movie(&layout, &distance, true, false, up, up, true, 50000000));
    distance = 0;
    assert(!mm_adjust_movie(&layout, &distance, true, false, idle, up, true, 50000000));
    assert(distance == 0);
}

static void check_panel(void)
{
    assert(mm_combine_panel(4, 2, true, true));
    assert(!mm_combine_panel(5, 2, true, true));
    assert(!mm_combine_panel(4, 1, true, true));
    assert(!mm_combine_panel(4, 2, false, true));
    assert(!mm_combine_panel(4, 2, true, false));
    XrCompositionLayerQuad panel;
    XrSpace space = (XrSpace)(uintptr_t)1;
    XrSwapchain chain = (XrSwapchain)(uintptr_t)2;
    assert(!mm_control_layer(&panel, space, chain, 2, NAN, 0));
    assert(!mm_control_layer(&panel, space, chain, 2, 1, -1));
    for (int i = 0; i <= 12; ++i) {
        float depth = i * 0.5f;
        float d = depth > 0 ? depth : 1.35f;
        assert(mm_control_layer(&panel, space, chain, 2, 2.0f, depth));
        assert(panel.eyeVisibility == XR_EYE_VISIBILITY_BOTH);
        assert(panel.layerFlags == XR_COMPOSITION_LAYER_BLEND_TEXTURE_SOURCE_ALPHA_BIT);
        assert(panel.subImage.imageRect.extent.width == 2304);
        assert(panel.subImage.imageRect.extent.height == (depth > 0 ? 1776 : 480));
        assert(fabsf(panel.pose.position.z + d) < 0.0001f);
        assert(fabsf(panel.pose.position.y + panel.size.height / 2 - (depth > 0 ? 0.3375f : -0.3375f) * d) < 0.0001f);
        XrVector2f point;
        XrPosef aim = {.orientation.w = 1, .position.y = -0.4625f * d};
        assert(mm_panel_hit(&panel, aim, &point));
        assert(fabsf(point.x - 576) < 0.001f && fabsf(point.y - 120) < 0.001f);
        aim.position.x = d;
        assert(!mm_panel_hit(&panel, aim, &point));
        aim.position.x = aim.position.y = 0;
        assert(!mm_panel_hit(&panel, aim, &point)); // The caption area never consumes input.
        float angle = -atanf(0.4625f) / 2;
        aim.orientation = (XrQuaternionf){sinf(angle), 0, 0, cosf(angle)};
        assert(mm_panel_hit(&panel, aim, &point));
        assert(fabsf(point.x - 576) < 0.001f && fabsf(point.y - 120) < 0.001f);
        aim.position.z = -d - 1;
        assert(!mm_panel_hit(&panel, aim, &point));
        aim = (XrPosef){.orientation.y = 1, .position.y = -0.4625f * d};
        assert(!mm_panel_hit(&panel, aim, &point));
    }
}

int main(void)
{
    check_live_controls();
    check_panel();
    struct mm_movie_layers view;
    XrSpace space = (XrSpace)(uintptr_t)1;
    XrSwapchain chain = (XrSwapchain)(uintptr_t)2;
    assert(compose(&view, space, chain, 1920, 1080, MM_FLAT, MM_MONO, false, false));
    assert(view.count == 1 && view.layers[0]->type == XR_TYPE_COMPOSITION_LAYER_QUAD);
    assert(view.eyes[0].quad.eyeVisibility == XR_EYE_VISIBILITY_BOTH && !view.layers[0]->next);
    assert(fabsf(view.eyes[0].quad.size.height - 1.35f) < 0.0001f);
    assert(compose(&view, space, chain, 3840, 1080, MM_CYLINDER, MM_FULL_SBS, true, true));
    assert(view.count == 2 && view.layers[1]->next == &view.quality);
    XrCompositionLayerPassthroughFB room = {.type = XR_TYPE_COMPOSITION_LAYER_PASSTHROUGH_FB,
        .layerHandle = (XrPassthroughLayerFB)(uintptr_t)3};
    XrCompositionLayerQuad captions;
    XrSwapchain caption_chain = (XrSwapchain)(uintptr_t)4;
    assert(!mm_subtitle_layer(&captions, space, caption_chain, 1280, 720, NAN));
    assert(!mm_subtitle_layer(&captions, space, caption_chain, 0, 720, 1));
    assert(!mm_subtitle_layer(&captions, space, XR_NULL_HANDLE, 1280, 720, 1));
    for (int i = 1; i <= 12; i++) {
        float distance = i * 0.5f;
        assert(mm_subtitle_layer(&captions, space, caption_chain, 1280, 720, distance));
        assert(captions.pose.position.z == -distance && captions.space == space);
        assert(captions.eyeVisibility == XR_EYE_VISIBILITY_BOTH && captions.subImage.swapchain != chain);
        assert(captions.subImage.imageRect.extent.width == 1280 && captions.subImage.imageRect.extent.height == 720);
        assert(captions.layerFlags == XR_COMPOSITION_LAYER_BLEND_TEXTURE_SOURCE_ALPHA_BIT);
        assert(fabsf(captions.size.width / distance - 1.2f) < 0.00001f);
        assert(fabsf(captions.size.height / distance - 0.675f) < 0.00001f);
    }
    const XrCompositionLayerBaseHeader *frame[4];
    assert(mm_frame_layers(&view, &room, &captions, false, frame) == 0);
    assert(mm_frame_layers(&view, &room, &captions, true, frame) == 4);
    assert(frame[3] == (const XrCompositionLayerBaseHeader *)&captions);
    assert(mm_frame_layers(&view, &room, NULL, true, frame) == 3);
    assert(frame[0]->type == XR_TYPE_COMPOSITION_LAYER_PASSTHROUGH_FB);
    assert(frame[1] == view.layers[0] && frame[2] == view.layers[1]);
    room.layerHandle = XR_NULL_HANDLE;
    assert(mm_frame_layers(&view, &room, NULL, true, frame) == 2);
    assert(frame[0] == view.layers[0] && frame[1] == view.layers[1]);
    assert(view.eyes[0].cylinder.eyeVisibility == XR_EYE_VISIBILITY_LEFT);
    assert(view.eyes[0].cylinder.subImage.imageRect.offset.x == 1920);
    assert(view.eyes[1].cylinder.subImage.imageRect.offset.x == 0);
    assert(fabsf(view.eyes[0].cylinder.aspectRatio - 16.0f / 9) < 0.0001f);
    assert(compose(&view, space, chain, 1920, 1080, MM_CYLINDER, MM_HALF_SBS, false, false));
    assert(fabsf(view.eyes[0].cylinder.aspectRatio - 16.0f / 9) < 0.0001f);
    assert(compose(&view, space, chain, 8192, 8192, MM_360, MM_FULL_TAB, false, false));
    assert(view.eyes[0].sphere.subImage.imageRect.offset.y == 4096);
    assert(view.eyes[1].sphere.subImage.imageRect.offset.y == 0);
    assert(compose(&view, space, chain, 8192, 8192, MM_360, MM_FULL_TAB, true, false));
    assert(view.eyes[0].sphere.subImage.imageRect.offset.y == 0);
    assert(view.eyes[1].sphere.subImage.imageRect.offset.y == 4096);
    assert(compose(&view, space, chain, 8192, 8192, MM_360, MM_FULL_TAB, false, false));
    assert(view.eyes[0].sphere.radius == 0 && view.eyes[0].sphere.centralHorizontalAngle > 6.28f);
    assert(compose(&view, space, chain, 1920, 1080, MM_180, MM_HALF_TAB, false, false));
    assert(view.eyes[1].sphere.centralHorizontalAngle > 3.14f && view.eyes[1].sphere.centralHorizontalAngle < 3.15f);
    assert(!compose(&view, space, chain, 101, 100, MM_FLAT, MM_FULL_SBS, false, false));
    assert(!compose(&view, space, chain, 100, 101, MM_FLAT, MM_FULL_TAB, false, false));
    assert(!compose(&view, space, chain, 0, 100, MM_FLAT, MM_MONO, false, false));
    struct mm_movie_layout anamorphic = {.width = 256, .height = 144, .pixel_aspect = 2,
        .projection = MM_FLAT, .packing = MM_FULL_SBS, .width_metres = 4, .distance_metres = 2, .arc_degrees = 90};
    assert(mm_movie_layers(&view, space, chain, &anamorphic, false));
    assert(view.eyes[0].quad.size.height == 2.25f && view.eyes[1].quad.size.height == 2.25f);
    assert(view.eyes[1].quad.subImage.imageRect.offset.x == 128);
    anamorphic.projection = MM_CYLINDER;
    anamorphic.pixel_aspect = 64.0f / 45;
    for (int i = MM_MONO; i <= MM_HALF_TAB; ++i) {
        anamorphic.packing = (enum mm_packing)i;
        anamorphic.width = i == MM_FULL_SBS ? 1440 : 720;
        anamorphic.height = i == MM_FULL_TAB ? 1152 : 576;
        assert(mm_movie_layers(&view, space, chain, &anamorphic, false));
        assert(fabsf(view.eyes[0].cylinder.aspectRatio - 16.0f / 9) < 0.0001f);
    }
    anamorphic.pixel_aspect = NAN;
    assert(!mm_movie_layers(&view, space, chain, &anamorphic, false));
    anamorphic.pixel_aspect = 0;
    assert(!mm_movie_layers(&view, space, chain, &anamorphic, false));
    struct mm_movie_layout layout = {.width = 3840, .height = 1080, .pixel_aspect = 1, .projection = MM_FLAT, .packing = MM_FULL_SBS,
        .width_metres = 4, .distance_metres = 1.5f, .arc_degrees = 90};
    assert(mm_movie_layers(&view, space, chain, &layout, false));
    assert(view.eyes[0].quad.size.width == 4 && view.eyes[1].quad.size.height == 2.25f);
    assert(view.eyes[0].quad.pose.position.z == -1.5f);
    layout.convergence_degrees = 1.5f;
    assert(mm_movie_layers(&view, space, chain, &layout, false));
    XrPosef left = view.eyes[0].quad.pose, right = view.eyes[1].quad.pose;
    assert(fabsf(left.position.x + right.position.x) < 0.00001f && left.position.x > 0.019f);
    assert(fabsf(hypotf(left.position.x, left.position.z) - layout.distance_metres) < 0.00001f);
    assert(fabsf((atan2f(left.position.x, -left.position.z) - atan2f(right.position.x, -right.position.z))
                 * 180.0f / 3.14159265f - layout.convergence_degrees) < 0.00001f);
    layout.swap_eyes = true;
    assert(mm_movie_layers(&view, space, chain, &layout, false));
    assert(view.eyes[0].quad.pose.position.x == left.position.x && view.eyes[0].quad.subImage.imageRect.offset.x == 1920);
    layout.packing = MM_MONO;
    assert(mm_movie_layers(&view, space, chain, &layout, false));
    assert(view.count == 1 && view.eyes[0].quad.pose.position.x == 0 && view.eyes[0].quad.pose.orientation.w == 1);
    layout.packing = MM_FULL_SBS;
    layout.convergence_degrees = 0;
    layout.projection = MM_CYLINDER;
    assert(mm_movie_layers(&view, space, chain, &layout, false));
    const XrCompositionLayerCylinderKHR *cylinder = &view.eyes[1].cylinder;
    assert(fabsf(cylinder->centralAngle - 1.57079633f) < 0.00001f);
    assert(fabsf(cylinder->radius * cylinder->centralAngle - 4.0f) < 0.00001f);
    assert(fabsf(cylinder->pose.position.z - cylinder->radius + 1.5f) < 0.00001f);
    layout.convergence_degrees = -2.0f;
    assert(mm_movie_layers(&view, space, chain, &layout, false));
    for (int i = 0; i < 2; i++) {
        const XrCompositionLayerCylinderKHR *eye = &view.eyes[i].cylinder;
        const float yaw = 2 * atan2f(eye->pose.orientation.y, eye->pose.orientation.w);
        assert(i == 0 ? yaw > 0 : yaw < 0);
        float cx = eye->pose.position.x - sinf(yaw) * eye->radius, cz = eye->pose.position.z - cosf(yaw) * eye->radius;
        assert(fabsf(hypotf(cx, cz) - layout.distance_metres) < 0.00001f);
    }
    layout.projection = MM_360;
    assert(mm_movie_layers(&view, space, chain, &layout, false));
    assert(view.eyes[0].sphere.radius == 0 && view.eyes[1].sphere.pose.position.x == 0);
    assert(view.eyes[0].sphere.pose.orientation.y == -view.eyes[1].sphere.pose.orientation.y);
    assert(view.eyes[0].sphere.pose.orientation.y > 0);
    layout.packing = MM_MONO;
    layout.projection_yaw = 90;
    layout.projection_pitch = 90;
    layout.projection_roll = -90;
    assert(mm_movie_layers(&view, space, chain, &layout, false));
    XrQuaternionf sphere = view.eyes[0].sphere.pose.orientation;
    // Y(-90) X(90) Z(90) sends the original up direction to -Z and forward to +Y.
    assert(fabsf(2 * (sphere.x*sphere.y - sphere.w*sphere.z)) < 0.00001f);
    assert(fabsf(2 * (sphere.y*sphere.z + sphere.w*sphere.x) + 1) < 0.00001f);
    assert(fabsf(-2 * (sphere.y*sphere.z - sphere.w*sphere.x) - 1) < 0.00001f);
    layout.projection_pitch = 91;
    assert(!mm_movie_layers(&view, space, chain, &layout, false));
    layout.projection_yaw = layout.projection_pitch = layout.projection_roll = 0;
    layout.projection = MM_FISHEYE;
    layout.lens_degrees = 180;
    assert(mm_movie_layers(&view, space, chain, &layout, false));
    assert(fabsf(view.eyes[0].sphere.centralHorizontalAngle - 3.14159265f) < 0.00001f);
    layout.lens_degrees = 220;
    assert(mm_movie_layers(&view, space, chain, &layout, false));
    assert(fabsf(view.eyes[0].sphere.centralHorizontalAngle - 6.28318531f) < 0.00001f);
    layout.lens_degrees = NAN;
    assert(!mm_movie_layers(&view, space, chain, &layout, false));
    for (enum mm_projection cube = MM_CUBEMAP; cube <= MM_CUBEMAP_1X6; cube++) {
        layout.projection = cube;
        layout.packing = MM_HALF_SBS;
        assert(mm_movie_layers(&view, space, chain, &layout, false));
        assert(view.count == 2 && view.eyes[0].sphere.eyeVisibility == XR_EYE_VISIBILITY_LEFT);
        assert(view.eyes[1].sphere.eyeVisibility == XR_EYE_VISIBILITY_RIGHT);
        assert(view.eyes[0].sphere.subImage.imageRect.extent.width == layout.width / 2);
        assert(view.eyes[0].sphere.subImage.imageRect.offset.x == layout.width / 2);
        assert(fabsf(view.eyes[0].sphere.centralHorizontalAngle - 6.28318531f) < 0.00001f);
        assert(mm_frame_layers(&view, NULL, &captions, true, frame) == 3);
        assert(frame[2] == (const XrCompositionLayerBaseHeader *)&captions);
    }
    layout.projection = MM_360;
    layout.convergence_degrees = NAN;
    assert(!mm_movie_layers(&view, space, chain, &layout, false));
    layout.convergence_degrees = 2.1f;
    assert(!mm_movie_layers(&view, space, chain, &layout, false));
    layout.convergence_degrees = 0;
    layout.arc_degrees = NAN;
    assert(!mm_movie_layers(&view, space, chain, &layout, false));
    layout.arc_degrees = 160;
    layout.distance_metres = 0;
    assert(!mm_movie_layers(&view, space, chain, &layout, false));
    layout.distance_metres = 6;
    layout.width_metres = INFINITY;
    assert(!mm_movie_layers(&view, space, chain, &layout, false));
}
