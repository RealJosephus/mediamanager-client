#include "color-space.h"
#include <stddef.h>

XrResult mm_set_rec709_output(XrInstance instance, XrSession session, bool enabled, bool *selected)
{
    *selected = false;
    if (!enabled) return XR_SUCCESS;
    PFN_xrSetColorSpaceFB set_color = NULL;
    XrResult result = xrGetInstanceProcAddr(instance, "xrSetColorSpaceFB", (PFN_xrVoidFunction *)&set_color);
    if (XR_FAILED(result)) return result;
    result = set_color(session, XR_COLOR_SPACE_REC709_FB);
    if (result == XR_ERROR_COLOR_SPACE_UNSUPPORTED_FB) return XR_SUCCESS;
    *selected = XR_SUCCEEDED(result);
    return result;
}
