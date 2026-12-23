#pragma once

#include <openxr/openxr.h>
#include <stdbool.h>

struct mm_movie_screen {
    XrSpace space;
    struct mm_origin_change *pending;
    bool recenter;
};

XrResult mm_schedule_origin_change(struct mm_movie_screen *screen, XrSession session,
                                   const XrEventDataReferenceSpaceChangePending *event);
XrResult mm_position_screen(struct mm_movie_screen *screen, XrSession session, XrSpace head, XrSpace local,
                            XrTime display_time, bool *changed);
void mm_release_screen(struct mm_movie_screen *screen);

// Reports a null space while positional or rotational tracking is unavailable.
XrResult mm_center_movie_space(XrSession session, XrSpace head, XrSpace local, XrTime display_time, XrSpace *screen);
