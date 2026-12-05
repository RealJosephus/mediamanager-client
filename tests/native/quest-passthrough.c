#include "passthrough.h"
#include <assert.h>
#include <stdbool.h>
#include <stdint.h>
#include <string.h>

static int features, layers, closed;
static bool reject_layer, missing_function;
static XrSession session = (XrSession)(uintptr_t)1;
static XrPassthroughFB feature = (XrPassthroughFB)(uintptr_t)2;
static XrPassthroughLayerFB layer = (XrPassthroughLayerFB)(uintptr_t)3;

static XrResult XRAPI_CALL create_feature(XrSession s, const XrPassthroughCreateInfoFB *info, XrPassthroughFB *out)
{
    assert(s == session && !features && info->type == XR_TYPE_PASSTHROUGH_CREATE_INFO_FB);
    assert(info->flags == XR_PASSTHROUGH_IS_RUNNING_AT_CREATION_BIT_FB);
    features++;
    *out = feature;
    return XR_SUCCESS;
}

static XrResult XRAPI_CALL create_layer(XrSession s, const XrPassthroughLayerCreateInfoFB *info, XrPassthroughLayerFB *out)
{
    assert(s == session && features == 1 && !layers && info->type == XR_TYPE_PASSTHROUGH_LAYER_CREATE_INFO_FB);
    assert(info->passthrough == feature && info->purpose == XR_PASSTHROUGH_LAYER_PURPOSE_RECONSTRUCTION_FB);
    assert(info->flags == XR_PASSTHROUGH_IS_RUNNING_AT_CREATION_BIT_FB);
    if (reject_layer) return XR_ERROR_RUNTIME_FAILURE;
    layers++;
    *out = layer;
    return XR_SUCCESS;
}

static XrResult XRAPI_CALL destroy_layer(XrPassthroughLayerFB handle)
{
    assert(handle == layer && layers == 1 && features == 1);
    layers--;
    return XR_SUCCESS;
}

static XrResult XRAPI_CALL destroy_feature(XrPassthroughFB handle)
{
    assert(handle == feature && features == 1 && !layers);
    features--;
    closed++;
    return XR_SUCCESS;
}

XRAPI_ATTR XrResult XRAPI_CALL xrGetInstanceProcAddr(XrInstance instance, const char *name, PFN_xrVoidFunction *fn)
{
    (void)instance;
    if (!strcmp(name, "xrCreatePassthroughFB")) *fn = (PFN_xrVoidFunction)create_feature;
    else if (!strcmp(name, "xrCreatePassthroughLayerFB")) *fn = (PFN_xrVoidFunction)create_layer;
    else if (!strcmp(name, "xrDestroyPassthroughFB")) *fn = (PFN_xrVoidFunction)destroy_feature;
    else if (!strcmp(name, "xrDestroyPassthroughLayerFB") && !missing_function) *fn = (PFN_xrVoidFunction)destroy_layer;
    else return XR_ERROR_FUNCTION_UNSUPPORTED;
    return XR_SUCCESS;
}

int main(void)
{
    struct mm_passthrough room = {0};
    missing_function = true;
    assert(mm_start_passthrough(XR_NULL_HANDLE, session, &room) == XR_ERROR_FUNCTION_UNSUPPORTED);
    assert(!features && !layers);
    missing_function = false;
    reject_layer = true;
    assert(mm_start_passthrough(XR_NULL_HANDLE, session, &room) == XR_ERROR_RUNTIME_FAILURE);
    assert(!features && !layers && closed == 1);
    reject_layer = false;
    for (int i = 0; i < 2; i++) {
        assert(mm_start_passthrough(XR_NULL_HANDLE, session, &room) == XR_SUCCESS);
        assert(mm_start_passthrough(XR_NULL_HANDLE, session, &room) == XR_SUCCESS);
        assert(room.layer.layerHandle == layer && room.layer.space == XR_NULL_HANDLE);
        assert(room.layer.flags == XR_COMPOSITION_LAYER_BLEND_TEXTURE_SOURCE_ALPHA_BIT);
        mm_stop_passthrough(&room);
        mm_stop_passthrough(&room);
        assert(!features && !layers && closed == i + 2);
    }
}
