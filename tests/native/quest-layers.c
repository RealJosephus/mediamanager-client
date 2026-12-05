#include <assert.h>
#include <math.h>
#include "layers.h"

static bool compose(struct mm_movie_layers *out, XrSpace space, XrSwapchain chain,
                    int width, int height, enum mm_projection projection, enum mm_packing packing,
                    bool swap, bool sharpen)
{
    const struct mm_movie_layout layout = {.width = width, .height = height, .projection = projection, .packing = packing,
        .swap_eyes = swap, .width_metres = 2.4f, .distance_metres = 2.0f, .arc_degrees = 70.0f};
    return mm_movie_layers(out, space, chain, &layout, sharpen);
}

int main(void)
{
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
    const XrCompositionLayerBaseHeader *frame[3];
    assert(mm_frame_layers(&view, &room, false, frame) == 0);
    assert(mm_frame_layers(&view, &room, true, frame) == 3);
    assert(frame[0]->type == XR_TYPE_COMPOSITION_LAYER_PASSTHROUGH_FB);
    assert(frame[1] == view.layers[0] && frame[2] == view.layers[1]);
    room.layerHandle = XR_NULL_HANDLE;
    assert(mm_frame_layers(&view, &room, true, frame) == 2);
    assert(frame[0] == view.layers[0] && frame[1] == view.layers[1]);
    assert(view.eyes[0].cylinder.eyeVisibility == XR_EYE_VISIBILITY_LEFT);
    assert(view.eyes[0].cylinder.subImage.imageRect.offset.x == 1920);
    assert(view.eyes[1].cylinder.subImage.imageRect.offset.x == 0);
    assert(fabsf(view.eyes[0].cylinder.aspectRatio - 16.0f / 9) < 0.0001f);
    assert(compose(&view, space, chain, 1920, 1080, MM_CYLINDER, MM_HALF_SBS, false, false));
    assert(fabsf(view.eyes[0].cylinder.aspectRatio - 16.0f / 9) < 0.0001f);
    assert(compose(&view, space, chain, 8192, 8192, MM_360, MM_FULL_TAB, false, false));
    assert(view.eyes[1].sphere.subImage.imageRect.offset.y == 4096);
    assert(view.eyes[0].sphere.radius == 0 && view.eyes[0].sphere.centralHorizontalAngle > 6.28f);
    assert(compose(&view, space, chain, 1920, 1080, MM_180, MM_HALF_TAB, false, false));
    assert(view.eyes[1].sphere.centralHorizontalAngle > 3.14f && view.eyes[1].sphere.centralHorizontalAngle < 3.15f);
    assert(!compose(&view, space, chain, 101, 100, MM_FLAT, MM_FULL_SBS, false, false));
    assert(!compose(&view, space, chain, 100, 101, MM_FLAT, MM_FULL_TAB, false, false));
    assert(!compose(&view, space, chain, 0, 100, MM_FLAT, MM_MONO, false, false));
    struct mm_movie_layout layout = {.width = 3840, .height = 1080, .projection = MM_FLAT, .packing = MM_FULL_SBS,
        .width_metres = 4, .distance_metres = 1.5f, .arc_degrees = 90};
    assert(mm_movie_layers(&view, space, chain, &layout, false));
    assert(view.eyes[0].quad.size.width == 4 && view.eyes[1].quad.size.height == 2.25f);
    assert(view.eyes[0].quad.pose.position.z == -1.5f);
    layout.projection = MM_CYLINDER;
    assert(mm_movie_layers(&view, space, chain, &layout, false));
    const XrCompositionLayerCylinderKHR *cylinder = &view.eyes[1].cylinder;
    assert(fabsf(cylinder->centralAngle - 1.57079633f) < 0.00001f);
    assert(fabsf(cylinder->radius * cylinder->centralAngle - 4.0f) < 0.00001f);
    assert(fabsf(cylinder->pose.position.z - cylinder->radius + 1.5f) < 0.00001f);
    layout.arc_degrees = NAN;
    assert(!mm_movie_layers(&view, space, chain, &layout, false));
    layout.arc_degrees = 160;
    layout.distance_metres = 0;
    assert(!mm_movie_layers(&view, space, chain, &layout, false));
    layout.distance_metres = 6;
    layout.width_metres = INFINITY;
    assert(!mm_movie_layers(&view, space, chain, &layout, false));
}
