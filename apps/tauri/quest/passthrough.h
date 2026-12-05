#pragma once

#include <openxr/openxr.h>

struct mm_passthrough {
    XrPassthroughFB feature;
    XrCompositionLayerPassthroughFB layer;
    PFN_xrDestroyPassthroughFB destroy_feature;
    PFN_xrDestroyPassthroughLayerFB destroy_layer;
};

XrResult mm_start_passthrough(XrInstance instance, XrSession session, struct mm_passthrough *room);
void mm_stop_passthrough(struct mm_passthrough *room);
