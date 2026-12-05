#pragma once

#include <openxr/openxr.h>

// Reports a null space while positional or rotational tracking is unavailable.
XrResult mm_center_movie_space(XrSession session, XrSpace head, XrSpace local, XrTime display_time, XrSpace *screen);
