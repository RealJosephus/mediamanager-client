// SPDX-License-Identifier: GPL-3.0-or-later
// Drive the production OpenXR input and space code with explicit device states.
// This covers hand loss and invalid poses independently of the Monado session.
#include "actions.h"
#include "space.h"
#include "layers.h"
#include <assert.h>
#include <math.h>

static struct mm_movie_actions controls;
static const XrSession session = (XrSession)(uintptr_t)1;
static const XrSpace head = (XrSpace)(uintptr_t)2, local = (XrSpace)(uintptr_t)3;
static XrActionStateVector2f left = {.type = XR_TYPE_ACTION_STATE_VECTOR2F};
static XrActionStateVector2f right = {.type = XR_TYPE_ACTION_STATE_VECTOR2F};
static XrResult sync_result = XR_SUCCESS;
static float grip, trigger;
static XrSpaceLocation tracked = {.type = XR_TYPE_SPACE_LOCATION};
static int centers, released;
static XrTime expected_time = 123;

XRAPI_ATTR XrResult XRAPI_CALL xrSyncActions(XrSession s, const XrActionsSyncInfo *sync)
{
    assert(s == session && sync->countActiveActionSets == 1 && sync->activeActionSets->actionSet == controls.set);
    return sync_result;
}

XRAPI_ATTR XrResult XRAPI_CALL xrGetActionStateBoolean(XrSession s, const XrActionStateGetInfo *info,
                                                      XrActionStateBoolean *out)
{
    assert(s == session && info->action && out->type == XR_TYPE_ACTION_STATE_BOOLEAN);
    out->isActive = XR_TRUE;
    out->changedSinceLastSync = out->currentState = XR_FALSE;
    return XR_SUCCESS;
}

XRAPI_ATTR XrResult XRAPI_CALL xrGetActionStateVector2f(XrSession s, const XrActionStateGetInfo *info,
                                                       XrActionStateVector2f *out)
{
    assert(s == session && out->type == XR_TYPE_ACTION_STATE_VECTOR2F);
    assert(info->action == controls.optics || info->action == controls.screen);
    *out = info->action == controls.optics ? left : right;
    return XR_SUCCESS;
}

XRAPI_ATTR XrResult XRAPI_CALL xrGetActionStateFloat(XrSession s, const XrActionStateGetInfo *info,
                                                    XrActionStateFloat *out)
{
    assert(s == session && out->type == XR_TYPE_ACTION_STATE_FLOAT);
    if (info->action == controls.trigger) {
        assert(info->subactionPath == controls.hands[0].path);
        out->currentState = trigger;
        out->isActive = XR_TRUE;
        return XR_SUCCESS;
    }
    assert(info->action == controls.captions);
    out->currentState = grip;
    out->isActive = left.isActive;
    return XR_SUCCESS;
}

XRAPI_ATTR XrResult XRAPI_CALL xrGetActionStatePose(XrSession s, const XrActionStateGetInfo *info,
                                                   XrActionStatePose *out)
{
    assert(s == session && info->action == controls.aim && out->type == XR_TYPE_ACTION_STATE_POSE);
    assert(info->subactionPath == controls.hands[0].path);
    out->isActive = XR_TRUE;
    return XR_SUCCESS;
}

static void sample(bool focused)
{
    enum mm_movie_command command;
    assert(mm_read_movie_actions(session, &controls, focused, &command) == sync_result);
    assert(command == MM_MOVIE_NONE);
}

static void check_controllers(void)
{
    controls.set = (XrActionSet)(uintptr_t)10;
    controls.optics = (XrAction)(uintptr_t)11;
    controls.screen = (XrAction)(uintptr_t)12;
    controls.captions = (XrAction)(uintptr_t)13;
    controls.toggle = (XrAction)(uintptr_t)14;
    left.isActive = XR_TRUE;
    sample(true);
    sample(true);
    left.currentState.x = 1;
    right.currentState.y = -1;
    right.isActive = XR_TRUE;
    sample(true);
    assert(controls.left.x == 1 && controls.right.y == 0);
    right.currentState.y = 0;
    sample(true);
    right.currentState.y = -1;
    grip = 0.6f;
    sample(true);
    assert(controls.left.x == 1 && controls.right.y == -1 && controls.moving_captions);
    struct mm_movie_layout layout = {.projection = MM_CYLINDER, .packing = MM_FULL_SBS,
        .width_metres = 2.4f, .distance_metres = 2, .arc_degrees = 70};
    float distance = 2;
    assert(mm_adjust_movie(&layout, &distance, true, false, controls.left, controls.right,
                           controls.moving_captions, 10000000));
    assert(fabsf(distance - 1.99f) < 0.0001f && layout.distance_metres == 2 && layout.convergence_degrees > 0);
    left.isActive = XR_FALSE;
    sample(true);
    assert(!controls.left.x && controls.right.y == -1 && !controls.moving_captions);
    left.isActive = XR_TRUE;
    grip = 0;
    sample(true);
    assert(!controls.left.x && controls.right.y == -1);
    sample(false);
    assert(!controls.left.x && !controls.right.y);
    sample(true);
    sample(true);
    assert(!controls.left.x && !controls.right.y);
    left.currentState.x = right.currentState.y = 0;
    sample(true);
    right.currentState.y = 1;
    sample(true);
    assert(controls.right.y == 1);
    sync_result = XR_SESSION_NOT_FOCUSED;
    sample(true);
    assert(!controls.right.y);
    sync_result = XR_SUCCESS;
    sample(true);
    sample(true);
    assert(!controls.right.y);
}

XRAPI_ATTR XrResult XRAPI_CALL xrLocateSpace(XrSpace space, XrSpace base, XrTime time, XrSpaceLocation *out)
{
    assert(space == head && base == local && time == expected_time && out->type == XR_TYPE_SPACE_LOCATION);
    *out = tracked;
    return XR_SUCCESS;
}

XRAPI_ATTR XrResult XRAPI_CALL xrCreateReferenceSpace(XrSession s, const XrReferenceSpaceCreateInfo *info, XrSpace *out)
{
    assert(s == session && info->type == XR_TYPE_REFERENCE_SPACE_CREATE_INFO);
    assert(info->referenceSpaceType == XR_REFERENCE_SPACE_TYPE_LOCAL);
    XrPosef p = info->poseInReferenceSpace;
    assert(p.position.x == 0.25f && p.position.y == -0.5f && p.position.z == 0.75f);
    assert(p.orientation.z == 0.5f && fabsf(p.orientation.w - sqrtf(0.75f)) < 0.0001f);
    ++centers;
    *out = (XrSpace)(uintptr_t)(3 + centers);
    return XR_SUCCESS;
}

XRAPI_ATTR XrResult XRAPI_CALL xrDestroySpace(XrSpace space)
{
    assert((uintptr_t)space == (uintptr_t)(4 + released));
    released++;
    return XR_SUCCESS;
}

static struct mm_pointer point(float pressure)
{
    trigger = pressure;
    struct mm_pointer pointer;
    assert(mm_pointer_input(session, &controls, 0, local, 123, &pointer) == XR_SUCCESS);
    return pointer;
}

static void check_pointer(void)
{
    controls.hands[0].path = (XrPath)100;
    controls.hands[0].aim = head;
    controls.trigger = (XrAction)(uintptr_t)20;
    controls.aim = (XrAction)(uintptr_t)21;
    const XrSpaceLocationFlags valid = XR_SPACE_LOCATION_POSITION_VALID_BIT | XR_SPACE_LOCATION_ORIENTATION_VALID_BIT;
    tracked.locationFlags = valid;
    tracked.pose.orientation.w = 1;
    sample(true);
    struct mm_pointer pointer = point(1);
    assert(pointer.tracked && pointer.pose.orientation.w == 1 && !pointer.held);
    assert(!point(0).released);
    pointer = point(0.6f);
    assert(pointer.pressed && pointer.held);
    pointer = point(0.4f);
    assert(!pointer.pressed && pointer.held);
    pointer = point(0.1f);
    assert(pointer.released && !pointer.held);
    assert(!point(0).released);
    assert(point(1).pressed);
    tracked.locationFlags = XR_SPACE_LOCATION_ORIENTATION_VALID_BIT;
    pointer = point(1);
    assert(!pointer.tracked && !pointer.held && !pointer.released);
    tracked.locationFlags = valid;
    assert(!point(1).pressed);
    assert(!point(0).released);
    assert(point(1).pressed);
    sample(false);
    assert(!point(1).tracked);
    sample(true);
    assert(!point(1).held);
    assert(!point(0).released);
    assert(point(1).pressed);
    assert(!point(NAN).held && !point(1).pressed);
    assert(!point(0).held && point(1).pressed);
    mm_cancel_movie_input(&controls);
    assert(!controls.hands[0].armed && !controls.hands[0].held && !controls.synchronized);
    sample(true);
    assert(!point(1).held && !point(0).released && point(1).pressed);
}

static void check_panel(void)
{
    for (int shared = 0; shared < 2; ++shared) {
        XrCompositionLayerQuad panel;
        assert(mm_control_layer(&panel, local, (XrSwapchain)(uintptr_t)5, shared + 1, 2, shared ? 2 : 0));
        float distance = -panel.pose.position.z;
        struct mm_pointer center = {.tracked = true, .pose = {.orientation.w = 1, .position.y = -0.4625f * distance}};
        struct mm_pointer outside = {.tracked = true, .pose.orientation.w = 1};
        for (int active = 0; active < 2; ++active) {
            int other = 1 - active, capture = 0;
            XrVector2f point = {0};
            struct mm_pointer hands[2] = {outside, outside};
            hands[other].pressed = hands[other].held = true;
            assert(mm_panel_pointer(&panel, hands, &capture, &point) == MM_PANEL_WAKE);
            assert(!capture);
            hands[active] = center;
            hands[active].pressed = hands[active].held = true;
            // Both triggers came down, only the one over a control owns the drag.
            int flags = mm_panel_pointer(&panel, hands, &capture, &point);
            assert(flags == (MM_PANEL_HIT | MM_PANEL_DOWN | MM_PANEL_HELD) && capture == active + 1);
            assert(fabsf(point.x - 576) < 0.001f && fabsf(point.y - 120) < 0.001f);
            hands[other] = hands[active];
            hands[active].pressed = false;
            hands[active].pose.position.x += 0.25f * distance;
            flags = mm_panel_pointer(&panel, hands, &capture, &point);
            assert(flags == (MM_PANEL_HIT | MM_PANEL_HELD) && capture == active + 1);
            assert(fabsf(point.x - 816) < 0.001f);
            hands[other].pressed = false;
            hands[active].tracked = false;
            assert(mm_panel_pointer(&panel, hands, &capture, &point) == MM_PANEL_CANCEL && !capture);
            hands[other].held = false;
            hands[other].released = true;
            assert(mm_panel_pointer(&panel, hands, &capture, &point) == MM_PANEL_HIT && !capture);
            hands[active] = center;
            hands[active].held = hands[active].pressed = true;
            assert(mm_panel_pointer(&panel, hands, &capture, &point) & MM_PANEL_DOWN);
            hands[active] = outside;
            hands[active].released = true;
            assert(mm_panel_pointer(&panel, hands, &capture, &point) == MM_PANEL_UP && !capture);
        }
    }
}

static bool position(struct mm_movie_screen *screen, XrTime time)
{
    expected_time = time;
    bool changed = false;
    assert(mm_position_screen(screen, session, head, local, time, &changed) == XR_SUCCESS);
    return changed;
}

static void check_origin_changes(XrSpace first)
{
    struct mm_movie_screen screen = {.space = first};
    XrEventDataReferenceSpaceChangePending event = {.type = XR_TYPE_EVENT_DATA_REFERENCE_SPACE_CHANGE_PENDING,
        .session = session, .referenceSpaceType = XR_REFERENCE_SPACE_TYPE_STAGE, .changeTime = 130};
    assert(mm_schedule_origin_change(&screen, session, &event) == XR_SUCCESS && !screen.pending);
    event.referenceSpaceType = XR_REFERENCE_SPACE_TYPE_LOCAL;
    assert(mm_schedule_origin_change(&screen, XR_NULL_HANDLE, &event) == XR_SUCCESS && !screen.pending);
    // Future notices need not arrive in order. A skipped frame may cross several.
    const XrTime times[] = {200, 150, 150, 130, 300};
    for (unsigned i = 0; i < sizeof(times) / sizeof(times[0]); ++i) {
        event.changeTime = times[i];
        event.poseValid = i % 2;
        assert(mm_schedule_origin_change(&screen, session, &event) == XR_SUCCESS);
    }
    assert(!position(&screen, 129) && screen.space == first && !released);
    tracked.locationFlags = XR_SPACE_LOCATION_ORIENTATION_VALID_BIT;
    assert(position(&screen, 130) && !screen.space && released == 1);
    assert(!position(&screen, 132) && !screen.space && centers == 1);
    tracked.locationFlags |= XR_SPACE_LOCATION_POSITION_VALID_BIT;
    assert(position(&screen, 133) && screen.space && centers == 2);
    assert(!position(&screen, 149) && released == 1);
    assert(position(&screen, 210) && centers == 3 && released == 2);
    assert(!position(&screen, 211) && screen.pending);
    // A user recenter can safely keep the old screen until tracking returns.
    screen.recenter = true;
    tracked.locationFlags = 0;
    assert(!position(&screen, 213) && screen.space && screen.recenter && released == 2);
    tracked.locationFlags = XR_SPACE_LOCATION_ORIENTATION_VALID_BIT | XR_SPACE_LOCATION_POSITION_VALID_BIT;
    assert(position(&screen, 214) && screen.space && !screen.recenter && released == 3);
    mm_release_screen(&screen);
    assert(!screen.space && !screen.pending && centers == released);
}

int main(void)
{
    check_controllers();
    check_pointer();
    check_panel();
    tracked.pose = (XrPosef){.orientation = {0, 0, 0.5f, sqrtf(0.75f)}, .position = {0.25f, -0.5f, 0.75f}};
    const XrSpaceLocationFlags flags[] = {0, XR_SPACE_LOCATION_POSITION_VALID_BIT, XR_SPACE_LOCATION_ORIENTATION_VALID_BIT,
        XR_SPACE_LOCATION_POSITION_VALID_BIT | XR_SPACE_LOCATION_ORIENTATION_VALID_BIT};
    for (unsigned i = 0; i < 4; ++i) {
        XrSpace next = local;
        tracked.locationFlags = flags[i];
        assert(mm_center_movie_space(session, head, local, 123, &next) == XR_SUCCESS);
        if (i < 3) assert(!next && !centers);
        else {
            assert(next && next != local && centers == 1);
            check_origin_changes(next);
        }
    }
    return 0;
}
