#include "space.h"

XrResult mm_center_movie_space(XrSession session, XrSpace head, XrSpace local, XrTime display_time, XrSpace *screen)
{
    *screen = XR_NULL_HANDLE;
    XrSpaceLocation pose = {.type = XR_TYPE_SPACE_LOCATION};
    XrResult result = xrLocateSpace(head, local, display_time, &pose);
    if (result != XR_SUCCESS) return result;
    const XrSpaceLocationFlags required = XR_SPACE_LOCATION_POSITION_VALID_BIT | XR_SPACE_LOCATION_ORIENTATION_VALID_BIT;
    if ((pose.locationFlags & required) != required) return XR_SUCCESS;
    XrReferenceSpaceCreateInfo info = {.type = XR_TYPE_REFERENCE_SPACE_CREATE_INFO,
        .referenceSpaceType = XR_REFERENCE_SPACE_TYPE_LOCAL, .poseInReferenceSpace = pose.pose};
    return xrCreateReferenceSpace(session, &info, screen);
}
