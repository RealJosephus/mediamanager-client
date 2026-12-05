#include "passthrough.h"

void mm_stop_passthrough(struct mm_passthrough *room)
{
    if (room->layer.layerHandle) room->destroy_layer(room->layer.layerHandle);
    if (room->feature) room->destroy_feature(room->feature);
    *room = (struct mm_passthrough){0};
}

XrResult mm_start_passthrough(XrInstance instance, XrSession session, struct mm_passthrough *room)
{
    if (room->layer.layerHandle) return XR_SUCCESS;
    PFN_xrCreatePassthroughFB create;
    PFN_xrCreatePassthroughLayerFB create_layer;
    XrResult result = xrGetInstanceProcAddr(instance, "xrCreatePassthroughFB", (PFN_xrVoidFunction *)&create);
    if (XR_FAILED(result)) return result;
    result = xrGetInstanceProcAddr(instance, "xrCreatePassthroughLayerFB", (PFN_xrVoidFunction *)&create_layer);
    if (XR_FAILED(result)) return result;
    result = xrGetInstanceProcAddr(instance, "xrDestroyPassthroughFB", (PFN_xrVoidFunction *)&room->destroy_feature);
    if (XR_FAILED(result)) return result;
    result = xrGetInstanceProcAddr(instance, "xrDestroyPassthroughLayerFB", (PFN_xrVoidFunction *)&room->destroy_layer);
    if (XR_FAILED(result)) return result;
    XrPassthroughCreateInfoFB info = {.type = XR_TYPE_PASSTHROUGH_CREATE_INFO_FB,
        .flags = XR_PASSTHROUGH_IS_RUNNING_AT_CREATION_BIT_FB};
    result = create(session, &info, &room->feature);
    if (XR_FAILED(result)) return result;
    XrPassthroughLayerCreateInfoFB layer = {.type = XR_TYPE_PASSTHROUGH_LAYER_CREATE_INFO_FB,
        .flags = XR_PASSTHROUGH_IS_RUNNING_AT_CREATION_BIT_FB, .passthrough = room->feature,
        .purpose = XR_PASSTHROUGH_LAYER_PURPOSE_RECONSTRUCTION_FB};
    room->layer = (XrCompositionLayerPassthroughFB){.type = XR_TYPE_COMPOSITION_LAYER_PASSTHROUGH_FB,
        .space = XR_NULL_HANDLE, .flags = XR_COMPOSITION_LAYER_BLEND_TEXTURE_SOURCE_ALPHA_BIT};
    result = create_layer(session, &layer, &room->layer.layerHandle);
    if (XR_FAILED(result)) mm_stop_passthrough(room);
    return result;
}
