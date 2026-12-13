#pragma once

#include <stdbool.h>
#include <openxr/openxr.h>

enum mm_movie_command { MM_MOVIE_NONE, MM_MOVIE_TOGGLE, MM_MOVIE_CENTER, MM_MOVIE_BACKGROUND, MM_MOVIE_LEAVE,
                        MM_MOVIE_DEPTH, MM_MOVIE_SWAP };
struct mm_hand {
    XrPath path;
    XrSpace aim;
    bool armed, held;
};

struct mm_pointer {
    XrPosef pose;
    bool tracked, pressed, held, released;
};

struct mm_movie_actions {
    XrActionSet set;
    XrAction toggle, center, background, leave, depth, swap, optics, screen, captions;
    XrAction aim, trigger;
    struct mm_hand hands[2];
    bool synchronized, left_ready, right_ready, moving_captions;
    XrVector2f left, right;
};

XrResult mm_attach_movie_actions(XrInstance instance, XrSession session, bool allow_depth, struct mm_movie_actions *actions);
XrResult mm_read_movie_actions(XrSession session, struct mm_movie_actions *actions, bool focused,
                               enum mm_movie_command *command);
XrResult mm_pointer_input(XrSession session, struct mm_movie_actions *actions, int hand,
                          XrSpace reference, XrTime time, struct mm_pointer *pointer);
