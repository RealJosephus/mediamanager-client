#include "actions.h"

static XrResult bind_controller(XrInstance instance, const struct mm_movie_actions *actions,
                                const char *profile, const char *toggle, const char *leave, const char *center,
                                const char *background, const char *depth)
{
    XrActionSuggestedBinding bindings[] = {{.action = actions->toggle}, {.action = actions->leave},
        {.action = actions->center}, {.action = actions->background}, {.action = actions->depth}};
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
    if (depth && actions->depth) {
        result = xrStringToPath(instance, depth, &bindings[4].binding);
        if (XR_FAILED(result)) return result;
        ++info.countSuggestedBindings;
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
    if (allow_depth) {
        XrActionCreateInfo depth = {.type = XR_TYPE_ACTION_CREATE_INFO, .actionType = XR_ACTION_TYPE_BOOLEAN_INPUT,
            .actionName = "toggle_depth", .localizedActionName = "Switch between 2D and depth conversion"};
        result = xrCreateAction(actions->set, &depth, &actions->depth);
        if (XR_FAILED(result)) return result;
    }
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
    return xrAttachSessionActionSets(session, &attach);
}

XrResult mm_read_movie_actions(XrSession session, struct mm_movie_actions *actions, bool focused,
                               enum mm_movie_command *command)
{
    *command = MM_MOVIE_NONE;
    if (!focused) {
        actions->synchronized = false;
        return XR_SUCCESS;
    }
    XrActiveActionSet active = {.actionSet = actions->set};
    XrActionsSyncInfo sync = {.type = XR_TYPE_ACTIONS_SYNC_INFO, .countActiveActionSets = 1, .activeActionSets = &active};
    XrResult result = xrSyncActions(session, &sync);
    if (result != XR_SUCCESS) {
        actions->synchronized = false;
        return result;
    }
    // Input held across a system overlay belongs to the previous focus period.
    if (!actions->synchronized) {
        actions->synchronized = true;
        return XR_SUCCESS;
    }
    const XrAction ordered[] = {actions->leave, actions->center, actions->background, actions->toggle, actions->depth};
    const enum mm_movie_command commands[] = {MM_MOVIE_LEAVE, MM_MOVIE_CENTER, MM_MOVIE_BACKGROUND, MM_MOVIE_TOGGLE, MM_MOVIE_DEPTH};
    for (unsigned int i = 0; i < sizeof(ordered) / sizeof(ordered[0]); i++) {
        if (!ordered[i]) continue;
        XrActionStateGetInfo get = {.type = XR_TYPE_ACTION_STATE_GET_INFO, .action = ordered[i]};
        XrActionStateBoolean state = {.type = XR_TYPE_ACTION_STATE_BOOLEAN};
        result = xrGetActionStateBoolean(session, &get, &state);
        if (result != XR_SUCCESS) return result;
        if (state.isActive && state.changedSinceLastSync && state.currentState) {
            *command = commands[i];
            break;
        }
    }
    return XR_SUCCESS;
}
