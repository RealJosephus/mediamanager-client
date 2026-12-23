#include "actions.h"
#include "layers.h"
#include <math.h>

static XrResult bind_controller(XrInstance instance, const struct mm_movie_actions *actions,
                                const char *profile, const char *toggle, const char *leave, const char *center,
                                const char *background, const char *depth)
{
    XrActionSuggestedBinding bindings[13] = {{.action = actions->toggle}, {.action = actions->leave},
        {.action = actions->center}, {.action = actions->background}, {.action = actions->swap},
        {.action = actions->optics}, {.action = actions->screen}, {.action = actions->captions}, {.action = actions->depth}};
    XrInteractionProfileSuggestedBinding info = {.type = XR_TYPE_INTERACTION_PROFILE_SUGGESTED_BINDING,
        .countSuggestedBindings = 4, .suggestedBindings = bindings};
    XrResult result = xrStringToPath(instance, profile, &info.interactionProfile);
    if (XR_FAILED(result)) return result;
    result = xrStringToPath(instance, toggle, &bindings[0].binding);
    if (XR_FAILED(result)) return result;
    result = xrStringToPath(instance, leave, &bindings[1].binding);
    if (XR_FAILED(result)) return result;
    result = xrStringToPath(instance, center, &bindings[2].binding);
    if (XR_FAILED(result)) return result;
    result = xrStringToPath(instance, background, &bindings[3].binding);
    if (XR_FAILED(result)) return result;
    if (depth) { // Touch profile. The simple controller has no sticks or grip.
        const char *paths[] = {"/user/hand/left/input/thumbstick/click", "/user/hand/left/input/thumbstick",
            "/user/hand/right/input/thumbstick", "/user/hand/left/input/squeeze/value", depth};
        for (unsigned int i = 0; i < (actions->depth ? 5u : 4u); ++i) {
            result = xrStringToPath(instance, paths[i], &bindings[4 + i].binding);
            if (XR_FAILED(result)) return result;
            ++info.countSuggestedBindings;
        }
    }
    const char *pointing[] = {"/user/hand/left/input/aim/pose", "/user/hand/right/input/aim/pose",
        "/user/hand/left/input/trigger/value", "/user/hand/right/input/trigger/value"};
    for (unsigned int i = 0; i < (depth ? 4u : 2u); ++i) {
        XrActionSuggestedBinding *binding = &bindings[info.countSuggestedBindings++];
        binding->action = i < 2 ? actions->aim : actions->trigger;
        result = xrStringToPath(instance, pointing[i], &binding->binding);
        if (XR_FAILED(result)) return result;
    }
    result = xrSuggestInteractionProfileBindings(instance, &info);
    // Runtimes can omit a controller profile and still support the other profile.
    return result == XR_ERROR_PATH_UNSUPPORTED ? XR_SUCCESS : result;
}

XrResult mm_attach_movie_actions(XrInstance instance, XrSession session, bool allow_depth, struct mm_movie_actions *actions)
{
    XrActionSetCreateInfo set = {.type = XR_TYPE_ACTION_SET_CREATE_INFO, .actionSetName = "movie",
        .localizedActionSetName = "Movie playback"};
    XrResult result = xrCreateActionSet(instance, &set, &actions->set);
    if (XR_FAILED(result)) return result;
    XrActionCreateInfo toggle = {.type = XR_TYPE_ACTION_CREATE_INFO, .actionType = XR_ACTION_TYPE_BOOLEAN_INPUT,
        .actionName = "play_pause", .localizedActionName = "Play or pause"};
    XrActionCreateInfo leave = {.type = XR_TYPE_ACTION_CREATE_INFO, .actionType = XR_ACTION_TYPE_BOOLEAN_INPUT,
        .actionName = "return_to_panel", .localizedActionName = "Return to panel"};
    XrActionCreateInfo center = {.type = XR_TYPE_ACTION_CREATE_INFO, .actionType = XR_ACTION_TYPE_BOOLEAN_INPUT,
        .actionName = "center_screen", .localizedActionName = "Center screen at current head position"};
    XrActionCreateInfo background = {.type = XR_TYPE_ACTION_CREATE_INFO, .actionType = XR_ACTION_TYPE_BOOLEAN_INPUT,
        .actionName = "switch_background", .localizedActionName = "Switch between black and surroundings"};
    result = xrCreateAction(actions->set, &toggle, &actions->toggle);
    if (XR_FAILED(result)) return result;
    result = xrCreateAction(actions->set, &leave, &actions->leave);
    if (XR_FAILED(result)) return result;
    result = xrCreateAction(actions->set, &center, &actions->center);
    if (XR_FAILED(result)) return result;
    result = xrCreateAction(actions->set, &background, &actions->background);
    if (XR_FAILED(result)) return result;
    XrActionCreateInfo swap = {.type = XR_TYPE_ACTION_CREATE_INFO, .actionType = XR_ACTION_TYPE_BOOLEAN_INPUT,
        .actionName = "swap_eyes", .localizedActionName = "Swap eyes"};
    XrActionCreateInfo optics = {.type = XR_TYPE_ACTION_CREATE_INFO, .actionType = XR_ACTION_TYPE_VECTOR2F_INPUT,
        .actionName = "adjust_optics", .localizedActionName = "Adjust convergence and curvature"};
    XrActionCreateInfo screen = {.type = XR_TYPE_ACTION_CREATE_INFO, .actionType = XR_ACTION_TYPE_VECTOR2F_INPUT,
        .actionName = "adjust_screen", .localizedActionName = "Adjust width and distance"};
    XrActionCreateInfo captions = {.type = XR_TYPE_ACTION_CREATE_INFO, .actionType = XR_ACTION_TYPE_FLOAT_INPUT,
        .actionName = "move_captions", .localizedActionName = "Adjust subtitle distance"};
    result = xrCreateAction(actions->set, &swap, &actions->swap);
    if (XR_FAILED(result)) return result;
    result = xrCreateAction(actions->set, &optics, &actions->optics);
    if (XR_FAILED(result)) return result;
    result = xrCreateAction(actions->set, &screen, &actions->screen);
    if (XR_FAILED(result)) return result;
    result = xrCreateAction(actions->set, &captions, &actions->captions);
    if (XR_FAILED(result)) return result;
    if (allow_depth) {
        XrActionCreateInfo depth = {.type = XR_TYPE_ACTION_CREATE_INFO, .actionType = XR_ACTION_TYPE_BOOLEAN_INPUT,
            .actionName = "toggle_depth", .localizedActionName = "Switch between 2D and depth conversion"};
        result = xrCreateAction(actions->set, &depth, &actions->depth);
        if (XR_FAILED(result)) return result;
    }
    XrPath hands[2];
    for (int i = 0; i < 2; i++) {
        result = xrStringToPath(instance, i ? "/user/hand/right" : "/user/hand/left", &hands[i]);
        if (XR_FAILED(result)) return result;
        actions->hands[i].path = hands[i];
    }
    XrActionCreateInfo aim = {.type = XR_TYPE_ACTION_CREATE_INFO, .actionType = XR_ACTION_TYPE_POSE_INPUT,
        .actionName = "point_at_controls", .localizedActionName = "Point at playback controls",
        .countSubactionPaths = 2, .subactionPaths = hands};
    XrActionCreateInfo trigger = {.type = XR_TYPE_ACTION_CREATE_INFO, .actionType = XR_ACTION_TYPE_FLOAT_INPUT,
        .actionName = "select_control", .localizedActionName = "Select or drag a playback control",
        .countSubactionPaths = 2, .subactionPaths = hands};
    result = xrCreateAction(actions->set, &aim, &actions->aim);
    if (XR_FAILED(result)) return result;
    result = xrCreateAction(actions->set, &trigger, &actions->trigger);
    if (XR_FAILED(result)) return result;
    result = bind_controller(instance, actions, "/interaction_profiles/khr/simple_controller",
        "/user/hand/right/input/select/click", "/user/hand/left/input/menu/click", "/user/hand/left/input/select/click",
        "/user/hand/right/input/menu/click", NULL);
    if (XR_FAILED(result)) return result;
    result = bind_controller(instance, actions, "/interaction_profiles/oculus/touch_controller",
        "/user/hand/right/input/a/click", "/user/hand/right/input/b/click", "/user/hand/right/input/thumbstick/click",
        "/user/hand/left/input/x/click", "/user/hand/left/input/y/click");
    if (XR_FAILED(result)) return result;
    XrSessionActionSetsAttachInfo attach = {.type = XR_TYPE_SESSION_ACTION_SETS_ATTACH_INFO,
        .countActionSets = 1, .actionSets = &actions->set};
    result = xrAttachSessionActionSets(session, &attach);
    if (XR_FAILED(result)) return result;
    for (int i = 0; i < 2; ++i) {
        XrActionSpaceCreateInfo space = {.type = XR_TYPE_ACTION_SPACE_CREATE_INFO, .action = actions->aim,
            .subactionPath = hands[i], .poseInActionSpace.orientation.w = 1};
        result = xrCreateActionSpace(session, &space, &actions->hands[i].aim);
        if (XR_FAILED(result)) return result;
    }
    return result;
}

static XrResult read_stick(XrSession session, XrAction action, bool *ready, XrVector2f *axes)
{
    XrActionStateGetInfo get = {.type = XR_TYPE_ACTION_STATE_GET_INFO, .action = action};
    XrActionStateVector2f state = {.type = XR_TYPE_ACTION_STATE_VECTOR2F};
    XrResult result = xrGetActionStateVector2f(session, &get, &state);
    // An inactive stick reports zeroes while its controller is asleep. Only
    // arm that hand after an active reading at rest, including on reconnect.
    if (result != XR_SUCCESS || !state.isActive) *ready = false;
    else if (!*ready) *ready = fabsf(state.currentState.x) < 0.15f && fabsf(state.currentState.y) < 0.15f;
    else *axes = state.currentState;
    return result;
}

void mm_cancel_movie_input(struct mm_movie_actions *actions)
{
    actions->synchronized = actions->moving_captions = false;
    actions->left = actions->right = (XrVector2f){0};
    actions->left_ready = actions->right_ready = false;
    for (int i = 0; i < 2; ++i) actions->hands[i].armed = actions->hands[i].held = false;
}

XrResult mm_read_movie_actions(XrSession session, struct mm_movie_actions *actions, bool focused,
                               enum mm_movie_command *command)
{
    *command = MM_MOVIE_NONE;
    actions->left = actions->right = (XrVector2f){0};
    actions->moving_captions = false;
    if (!focused) {
        mm_cancel_movie_input(actions);
        return XR_SUCCESS;
    }
    XrActiveActionSet active = {.actionSet = actions->set};
    XrActionsSyncInfo sync = {.type = XR_TYPE_ACTIONS_SYNC_INFO, .countActiveActionSets = 1, .activeActionSets = &active};
    XrResult result = xrSyncActions(session, &sync);
    if (result != XR_SUCCESS) {
        mm_cancel_movie_input(actions);
        return result;
    }
    // Input held across a system overlay belongs to the previous focus period.
    if (!actions->synchronized) {
        actions->synchronized = true;
        XrVector2f ignored = {0};
        result = read_stick(session, actions->optics, &actions->left_ready, &ignored);
        if (result != XR_SUCCESS) return result;
        return read_stick(session, actions->screen, &actions->right_ready, &ignored);
    }
    const XrAction ordered[] = {actions->leave, actions->center, actions->background, actions->toggle, actions->depth, actions->swap};
    const enum mm_movie_command commands[] = {MM_MOVIE_LEAVE, MM_MOVIE_CENTER, MM_MOVIE_BACKGROUND, MM_MOVIE_TOGGLE, MM_MOVIE_DEPTH, MM_MOVIE_SWAP};
    for (unsigned int i = 0; i < sizeof(ordered) / sizeof(ordered[0]); i++) {
        if (!ordered[i]) continue;
        XrActionStateGetInfo get = {.type = XR_TYPE_ACTION_STATE_GET_INFO, .action = ordered[i]};
        XrActionStateBoolean state = {.type = XR_TYPE_ACTION_STATE_BOOLEAN};
        result = xrGetActionStateBoolean(session, &get, &state);
        if (result != XR_SUCCESS) return result;
        if (state.isActive && state.changedSinceLastSync && state.currentState) {
            *command = commands[i];
            return XR_SUCCESS;
        }
    }
    XrVector2f left = {0}, right = {0};
    result = read_stick(session, actions->optics, &actions->left_ready, &left);
    if (result != XR_SUCCESS) return result;
    result = read_stick(session, actions->screen, &actions->right_ready, &right);
    if (result != XR_SUCCESS) return result;
    XrActionStateGetInfo grip = {.type = XR_TYPE_ACTION_STATE_GET_INFO, .action = actions->captions};
    XrActionStateFloat pressure = {.type = XR_TYPE_ACTION_STATE_FLOAT};
    result = xrGetActionStateFloat(session, &grip, &pressure);
    if (result != XR_SUCCESS) return result;
    actions->left = left;
    actions->right = right;
    actions->moving_captions = pressure.isActive && pressure.currentState >= 0.5f;
    return XR_SUCCESS;
}

XrResult mm_pointer_input(XrSession session, struct mm_movie_actions *actions, int hand,
                          XrSpace reference, XrTime time, struct mm_pointer *pointer)
{
    *pointer = (struct mm_pointer){0};
    struct mm_hand *input = &actions->hands[hand];
    if (!actions->synchronized) {
        input->armed = input->held = false;
        return XR_SUCCESS;
    }
    XrActionStateGetInfo get = {.type = XR_TYPE_ACTION_STATE_GET_INFO, .action = actions->aim, .subactionPath = input->path};
    XrActionStatePose pose = {.type = XR_TYPE_ACTION_STATE_POSE};
    XrResult result = xrGetActionStatePose(session, &get, &pose);
    if (result != XR_SUCCESS) return result;
    if (pose.isActive) {
        XrSpaceLocation location = {.type = XR_TYPE_SPACE_LOCATION};
        result = xrLocateSpace(input->aim, reference, time, &location);
        if (result != XR_SUCCESS) return result;
        const XrSpaceLocationFlags required = XR_SPACE_LOCATION_POSITION_VALID_BIT | XR_SPACE_LOCATION_ORIENTATION_VALID_BIT;
        pointer->tracked = (location.locationFlags & required) == required;
        if (pointer->tracked) pointer->pose = location.pose;
    }
    get.action = actions->trigger;
    XrActionStateFloat pressure = {.type = XR_TYPE_ACTION_STATE_FLOAT};
    result = xrGetActionStateFloat(session, &get, &pressure);
    if (result != XR_SUCCESS) return result;
    if (!pointer->tracked || !pressure.isActive || !isfinite(pressure.currentState)) {
        input->armed = input->held = false;
        return XR_SUCCESS;
    }
    if (pressure.currentState <= 0.25f) {
        pointer->released = input->held;
        input->armed = true;
        input->held = false;
    } else if (input->armed && pressure.currentState >= 0.55f) {
        pointer->pressed = !input->held;
        input->held = true;
    }
    pointer->held = input->held;
    return XR_SUCCESS;
}

int mm_panel_pointer(const XrCompositionLayerQuad *panel, const struct mm_pointer hands[2],
                     int *capture, XrVector2f *point)
{
    XrVector2f coords[2] = {0};
    bool hit[2];
    for (int i = 0; i < 2; ++i)
        hit[i] = hands[i].tracked && mm_panel_hit(panel, hands[i].pose, &coords[i]);
    *point = (XrVector2f){0};
    int flags = 0;
    int hand = *capture - 1;
    if (hand < 0) {
        // A trigger outside the controls can wake the overlay, but may
        // neither block the other hand nor start a drag by moving inside.
        if (hit[1] && hands[1].pressed) hand = 1;
        else if (hit[0] && hands[0].pressed) hand = 0;
        if (hand < 0) {
            if (hands[0].pressed || hands[1].pressed) flags |= MM_PANEL_WAKE;
            hand = hit[1] ? 1 : 0;
            if (!hit[hand]) return flags;
            *point = coords[hand];
            return flags | MM_PANEL_HIT;
        }
        *capture = hand + 1;
        flags |= MM_PANEL_DOWN;
    }
    if (!hands[hand].tracked || (!hands[hand].held && !hands[hand].released)) {
        *capture = 0;
        return MM_PANEL_CANCEL;
    }
    if (hit[hand]) {
        flags |= MM_PANEL_HIT;
        *point = coords[hand];
    }
    if (hands[hand].held) return flags | MM_PANEL_HELD;
    *capture = 0;
    return flags | MM_PANEL_UP;
}
