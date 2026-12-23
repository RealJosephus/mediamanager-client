#include "space.h"
#include <stdlib.h>

struct mm_origin_change {
    XrTime time;
    struct mm_origin_change *next;
};

XrResult mm_schedule_origin_change(struct mm_movie_screen *screen, XrSession session,
                                   const XrEventDataReferenceSpaceChangePending *event)
{
    if (event->session != session || event->referenceSpaceType != XR_REFERENCE_SPACE_TYPE_LOCAL) return XR_SUCCESS;
    struct mm_origin_change **link = &screen->pending;
    while (*link && (*link)->time < event->changeTime) link = &(*link)->next;
    if (*link && (*link)->time == event->changeTime) return XR_SUCCESS;
    struct mm_origin_change *change = malloc(sizeof(*change));
    if (!change) return XR_ERROR_OUT_OF_MEMORY;
    *change = (struct mm_origin_change){.time = event->changeTime, .next = *link};
    *link = change;
    return XR_SUCCESS;
}

static void pop_origin_change(struct mm_movie_screen *screen)
{
    struct mm_origin_change *change = screen->pending;
    screen->pending = change->next;
    free(change);
}

void mm_release_screen(struct mm_movie_screen *screen)
{
    while (screen->pending) pop_origin_change(screen);
    if (screen->space) xrDestroySpace(screen->space);
    *screen = (struct mm_movie_screen){0};
}

XrResult mm_position_screen(struct mm_movie_screen *screen, XrSession session, XrSpace head, XrSpace local,
                            XrTime display_time, bool *changed)
{
    *changed = false;
    // The runtime changes every LOCAL space at changeTime. Center the movie on
    // the viewer in the new frame, never at the previous origin's head offset.
    while (screen->pending && screen->pending->time <= display_time) {
        pop_origin_change(screen);
        *changed = true;
    }
    if (*changed && screen->space) {
        xrDestroySpace(screen->space);
        screen->space = XR_NULL_HANDLE;
    }
    if (screen->space && !screen->recenter) return XR_SUCCESS;
    XrSpace next = XR_NULL_HANDLE;
    XrResult result = mm_center_movie_space(session, head, local, display_time, &next);
    if (result != XR_SUCCESS || !next) return result;
    if (screen->space) xrDestroySpace(screen->space);
    screen->space = next;
    screen->recenter = false;
    *changed = true;
    return XR_SUCCESS;
}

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
