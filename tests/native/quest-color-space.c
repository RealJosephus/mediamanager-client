#include <assert.h>
#include <string.h>
#include "color-space.h"

static int lookups, sets;
static XrResult lookup_result = XR_SUCCESS, set_result = XR_SUCCESS;
static const XrSession movie = (XrSession)(uintptr_t)42;

static XrResult XRAPI_CALL set_color(XrSession session, XrColorSpaceFB space)
{
    assert(session == movie && space == XR_COLOR_SPACE_REC709_FB);
    sets++;
    return set_result;
}

XRAPI_ATTR XrResult XRAPI_CALL xrGetInstanceProcAddr(XrInstance instance, const char *name, PFN_xrVoidFunction *fn)
{
    (void)instance;
    assert(!strcmp(name, "xrSetColorSpaceFB"));
    lookups++;
    if (XR_SUCCEEDED(lookup_result)) *fn = (PFN_xrVoidFunction)set_color;
    return lookup_result;
}

int main(void)
{
    bool selected = true;
    assert(mm_set_rec709_output(XR_NULL_HANDLE, movie, false, &selected) == XR_SUCCESS);
    assert(!selected && !lookups && !sets);
    assert(mm_set_rec709_output(XR_NULL_HANDLE, movie, true, &selected) == XR_SUCCESS);
    assert(selected && lookups == 1 && sets == 1);
    set_result = XR_ERROR_COLOR_SPACE_UNSUPPORTED_FB;
    assert(mm_set_rec709_output(XR_NULL_HANDLE, movie, true, &selected) == XR_SUCCESS && !selected);
    set_result = XR_ERROR_SESSION_LOST;
    assert(mm_set_rec709_output(XR_NULL_HANDLE, movie, true, &selected) == XR_ERROR_SESSION_LOST && !selected);
    lookup_result = XR_ERROR_INSTANCE_LOST;
    assert(mm_set_rec709_output(XR_NULL_HANDLE, movie, true, &selected) == XR_ERROR_INSTANCE_LOST);
    assert(!selected && lookups == 4 && sets == 3);
}
