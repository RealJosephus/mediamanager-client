#define XR_USE_PLATFORM_ANDROID
#define XR_USE_GRAPHICS_API_OPENGL_ES
#include <android/log.h>
#include <android/native_window_jni.h>
#include <dlfcn.h>
#include <EGL/egl.h>
#include <EGL/eglext.h>
#include <GLES3/gl3.h>
#include <jni.h>
#include <math.h>
#include <openxr/openxr_platform.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>
#include "actions.h"
#include "buffer-import.h"
#include "color-space.h"
#include "compute.h"
#include "layers.h"
#include "passthrough.h"
#include "space.h"

struct movie {
    JNIEnv *env;
    jobject activity, surface, subtitle_surface, panel_surface;
    jmethodID prepare_panel, draw_panel;
    XrSwapchain panel_chain;
    XrCompositionLayerQuad panel_layer;
    int panel_scale, capture;
    bool shared_captions, panel_menu, cancel_capture;
    enum mm_movie_command panel_command;
    jmethodID start_video, stop_video, present_video, should_exit;
    jmethodID record_depth;
    XrTime last_report;
    jlong traced_frames, trace_interruptions;
    bool tracing_visible;
    EGLDisplay display;
    EGLContext context;
    EGLSurface pbuffer;
    bool egl_initialized;
    XrInstance instance;
    XrSession session;
    XrSpace local, head, screen;
    XrSwapchain chain;
    XrSwapchain subtitle_chain;
    XrCompositionLayerQuad subtitle_layer;
    int subtitle_width, subtitle_height;
    float subtitle_distance;
    XrEnvironmentBlendMode blend;
    bool running, feeding, visible, focused, requested_exit;
    struct mm_movie_actions actions;
    struct mm_movie_layout layout;
    bool sharpen, recenter;
    bool tone_mapped, color_space_extension;
    bool depth, depth_active;
    bool room_supported, room_requested, room_interrupted;
    struct mm_passthrough room;
    struct mm_movie_layers layers;
    char error[192];
};

static bool checked(struct movie *m, XrResult result, const char *operation)
{
    if (XR_SUCCEEDED(result)) return true;
    snprintf(m->error, sizeof(m->error), "%s failed (OpenXR %d)", operation, (int)result);
    return false;
}

static bool fail(struct movie *m, const char *message)
{
    snprintf(m->error, sizeof(m->error), "%s", message);
    return false;
}

static bool update_movie_layers(struct movie *m, XrSpace space)
{
    struct mm_movie_layout layout = m->layout;
    if (m->depth && !m->depth_active) layout.convergence_degrees = 0;
    return mm_movie_layers(&m->layers, space, m->chain, &layout, m->sharpen)
        || fail(m, "Invalid screen geometry or stereo video dimensions");
}

static bool check_jni(struct movie *m, const char *operation)
{
    if (!(*m->env)->ExceptionCheck(m->env)) return true;
    (*m->env)->ExceptionDescribe(m->env);
    (*m->env)->ExceptionClear(m->env);
    if (!m->error[0]) snprintf(m->error, sizeof(m->error), "%s raised a Java exception", operation);
    return false;
}

static uint32_t extension_version(const XrExtensionProperties *items, uint32_t count, const char *name)
{
    for (uint32_t i = 0; i < count; i++)
        if (strcmp(items[i].extensionName, name) == 0) return items[i].extensionVersion;
    return 0;
}

static bool open_instance(struct movie *m, JavaVM *vm, enum mm_projection projection, bool *sharpen)
{
    PFN_xrInitializeLoaderKHR initialize = NULL;
    if (!checked(m, xrGetInstanceProcAddr(XR_NULL_HANDLE, "xrInitializeLoaderKHR",
                 (PFN_xrVoidFunction *)&initialize), "Android loader lookup")) return false;
    XrLoaderInitInfoAndroidKHR loader = {.type = XR_TYPE_LOADER_INIT_INFO_ANDROID_KHR,
        .applicationVM = vm, .applicationContext = m->activity};
    if (!checked(m, initialize((const XrLoaderInitInfoBaseHeaderKHR *)&loader), "Android loader initialization")) return false;
    uint32_t count = 0;
    if (!checked(m, xrEnumerateInstanceExtensionProperties(NULL, 0, &count, NULL), "Runtime discovery")) return false;
    if (count == 0) return fail(m, "The OpenXR runtime offers no Android extensions");
    XrExtensionProperties *extensions = calloc(count, sizeof(*extensions));
    if (!extensions) return fail(m, "Cannot allocate the OpenXR extension list");
    for (uint32_t i = 0; i < count; i++) extensions[i].type = XR_TYPE_EXTENSION_PROPERTIES;
    bool ok = checked(m, xrEnumerateInstanceExtensionProperties(NULL, count, &count, extensions), "Extension discovery");
    const char *names[7] = {XR_KHR_ANDROID_CREATE_INSTANCE_EXTENSION_NAME, XR_KHR_OPENGL_ES_ENABLE_EXTENSION_NAME,
                            XR_KHR_ANDROID_SURFACE_SWAPCHAIN_EXTENSION_NAME};
    uint32_t used = 3;
    if (projection == MM_CYLINDER) names[used++] = XR_KHR_COMPOSITION_LAYER_CYLINDER_EXTENSION_NAME;
    if (projection >= MM_180) names[used++] = XR_KHR_COMPOSITION_LAYER_EQUIRECT2_EXTENSION_NAME;
    for (uint32_t i = 0; ok && i < used; i++) {
        if (!extension_version(extensions, count, names[i])) {
            snprintf(m->error, sizeof(m->error), "The headset does not offer %s", names[i]);
            ok = false;
        }
    }
    *sharpen = ok && extension_version(extensions, count, XR_FB_COMPOSITION_LAYER_SETTINGS_EXTENSION_NAME);
    if (*sharpen) names[used++] = XR_FB_COMPOSITION_LAYER_SETTINGS_EXTENSION_NAME;
    m->room_supported = ok && extension_version(extensions, count, XR_FB_PASSTHROUGH_EXTENSION_NAME) >= 3;
    if (m->room_supported) names[used++] = XR_FB_PASSTHROUGH_EXTENSION_NAME;
    m->color_space_extension = ok && m->tone_mapped && extension_version(extensions, count, XR_FB_COLOR_SPACE_EXTENSION_NAME);
    if (m->color_space_extension) names[used++] = XR_FB_COLOR_SPACE_EXTENSION_NAME;
    free(extensions);
    if (!ok) return false;
    XrInstanceCreateInfoAndroidKHR android = {.type = XR_TYPE_INSTANCE_CREATE_INFO_ANDROID_KHR,
        .applicationVM = vm, .applicationActivity = m->activity};
    XrInstanceCreateInfo info = {.type = XR_TYPE_INSTANCE_CREATE_INFO, .next = &android,
        .applicationInfo = {.applicationName = "MediaManager", .applicationVersion = 1, .apiVersion = XR_API_VERSION_1_1},
        .enabledExtensionCount = used, .enabledExtensionNames = names};
    return checked(m, xrCreateInstance(&info, &m->instance), "Instance creation");
}

static bool open_session(struct movie *m, XrSystemId system)
{
    PFN_xrGetOpenGLESGraphicsRequirementsKHR requirements = NULL;
    XrGraphicsRequirementsOpenGLESKHR limits = {.type = XR_TYPE_GRAPHICS_REQUIREMENTS_OPENGL_ES_KHR};
    if (!checked(m, xrGetInstanceProcAddr(m->instance, "xrGetOpenGLESGraphicsRequirementsKHR",
                 (PFN_xrVoidFunction *)&requirements), "Graphics requirements lookup") ||
        !checked(m, requirements(m->instance, system, &limits), "Graphics requirements")) return false;
    m->display = eglGetDisplay(EGL_DEFAULT_DISPLAY);
    const EGLint surface_types = EGL_PBUFFER_BIT | (m->depth || m->layout.projection >= MM_FISHEYE ? EGL_WINDOW_BIT : 0);
    const EGLint attributes[] = {EGL_RENDERABLE_TYPE, EGL_OPENGL_ES3_BIT_KHR, EGL_SURFACE_TYPE, surface_types,
        EGL_RED_SIZE, 8, EGL_GREEN_SIZE, 8, EGL_BLUE_SIZE, 8, EGL_NONE};
    EGLint found = 0;
    EGLConfig config = NULL;
    if (m->display == EGL_NO_DISPLAY || !eglInitialize(m->display, NULL, NULL))
        return fail(m, "Cannot select an OpenGL ES display for the headset");
    m->egl_initialized = true;
    if (!eglChooseConfig(m->display, attributes, &config, 1, &found) || !found)
        return fail(m, "Cannot select an OpenGL ES display for the headset");
    const EGLint es3[] = {EGL_CONTEXT_CLIENT_VERSION, 3, EGL_NONE};
    const EGLint size[] = {EGL_WIDTH, 16, EGL_HEIGHT, 16, EGL_NONE};
    m->context = eglCreateContext(m->display, config, EGL_NO_CONTEXT, es3);
    m->pbuffer = eglCreatePbufferSurface(m->display, config, size);
    if (m->context == EGL_NO_CONTEXT || m->pbuffer == EGL_NO_SURFACE ||
        !eglMakeCurrent(m->display, m->pbuffer, m->pbuffer, m->context))
        return fail(m, "Cannot create the headset graphics context");
    GLint major = 0, minor = 0;
    glGetIntegerv(GL_MAJOR_VERSION, &major);
    glGetIntegerv(GL_MINOR_VERSION, &minor);
    XrVersion version = XR_MAKE_VERSION(major, minor, 0);
    if (version < limits.minApiVersionSupported || version > limits.maxApiVersionSupported)
        return fail(m, "The OpenGL ES context is outside the runtime's supported range");
    XrGraphicsBindingOpenGLESAndroidKHR binding = {.type = XR_TYPE_GRAPHICS_BINDING_OPENGL_ES_ANDROID_KHR,
        .display = m->display, .config = config, .context = m->context};
    XrSessionCreateInfo session = {.type = XR_TYPE_SESSION_CREATE_INFO, .next = &binding, .systemId = system};
    if (!checked(m, xrCreateSession(m->instance, &session, &m->session), "Session creation")) return false;
    XrReferenceSpaceCreateInfo space = {.type = XR_TYPE_REFERENCE_SPACE_CREATE_INFO,
        .referenceSpaceType = XR_REFERENCE_SPACE_TYPE_LOCAL, .poseInReferenceSpace.orientation.w = 1};
    if (!checked(m, xrCreateReferenceSpace(m->session, &space, &m->local), "Local space creation")) return false;
    space.referenceSpaceType = XR_REFERENCE_SPACE_TYPE_VIEW;
    return checked(m, xrCreateReferenceSpace(m->session, &space, &m->head), "Head space creation");
}

static bool open_movie(struct movie *m, JavaVM *vm)
{
    if (!open_instance(m, vm, m->layout.projection, &m->sharpen)) return false;
    const int width = m->layout.width, height = m->layout.height;
    XrSystemGetInfo request = {.type = XR_TYPE_SYSTEM_GET_INFO, .formFactor = XR_FORM_FACTOR_HEAD_MOUNTED_DISPLAY};
    XrSystemId system = XR_NULL_SYSTEM_ID;
    XrSystemPassthroughProperties2FB room = {.type = XR_TYPE_SYSTEM_PASSTHROUGH_PROPERTIES2_FB};
    XrSystemProperties props = {.type = XR_TYPE_SYSTEM_PROPERTIES, .next = m->room_supported ? &room : NULL};
    if (!checked(m, xrGetSystem(m->instance, &request, &system), "Headset discovery") ||
        !checked(m, xrGetSystemProperties(m->instance, system, &props), "Headset capabilities")) return false;
    const XrPassthroughCapabilityFlagsFB required = XR_PASSTHROUGH_CAPABILITY_BIT_FB | XR_PASSTHROUGH_CAPABILITY_COLOR_BIT_FB;
    uint32_t needed_layers = (m->layout.packing == MM_MONO ? 1u : 2u) + (m->subtitle_distance > 0);
    if (props.graphicsProperties.maxLayerCount < needed_layers)
        return fail(m, "This headset has too few composition layers for this movie");
    m->room_supported = (room.capabilities & required) == required && props.graphicsProperties.maxLayerCount > needed_layers;
    m->shared_captions = mm_combine_panel(props.graphicsProperties.maxLayerCount,
        m->layout.packing == MM_MONO ? 1u : 2u, m->subtitle_distance > 0, m->room_supported);
    if (props.graphicsProperties.maxLayerCount < needed_layers + (m->shared_captions ? 0u : 1u) + m->room_supported)
        return fail(m, "This headset has too few layers for the playback controls");
    if (m->room_requested && !m->room_supported) return fail(m, "This headset cannot show color passthrough with this movie");
    if (width <= 0 || height <= 0 || (uint32_t)width > props.graphicsProperties.maxSwapchainImageWidth ||
        (uint32_t)height > props.graphicsProperties.maxSwapchainImageHeight)
        return fail(m, "The movie dimensions exceed this headset's swapchain limits");
    uint32_t count = 0;
    if (!checked(m, xrEnumerateEnvironmentBlendModes(m->instance, system, XR_VIEW_CONFIGURATION_TYPE_PRIMARY_STEREO,
        0, &count, NULL), "Environment blend modes")) return false;
    if (count == 0) return fail(m, "The headset offers no environment blend modes");
    XrEnvironmentBlendMode *modes = calloc(count, sizeof(*modes));
    if (!modes) return fail(m, "Cannot allocate the headset blend modes");
    bool ok = checked(m, xrEnumerateEnvironmentBlendModes(m->instance, system, XR_VIEW_CONFIGURATION_TYPE_PRIMARY_STEREO,
        count, &count, modes), "Environment blend modes");
    if (ok) {
        for (uint32_t i = 0; i < count; i++) if (modes[i] == XR_ENVIRONMENT_BLEND_MODE_OPAQUE) m->blend = modes[i];
    }
    free(modes);
    if (!ok) return false;
    if (!m->blend) return fail(m, "The headset cannot present an opaque cinema environment");
    if (!open_session(m, system)) return false;
    if (m->tone_mapped) {
        bool selected;
        if (!checked(m, mm_set_rec709_output(m->instance, m->session, m->color_space_extension, &selected),
                     "Movie color space")) return false;
        __android_log_print(ANDROID_LOG_INFO, "MMOpenXR", "Tone-mapped output: %s primaries", selected ? "Rec. 709" : "runtime default");
    }
    if (!checked(m, mm_attach_movie_actions(m->instance, m->session, m->depth, &m->actions), "Controller setup")) return false;
    PFN_xrCreateSwapchainAndroidSurfaceKHR create_surface = NULL;
    if (!checked(m, xrGetInstanceProcAddr(m->instance, "xrCreateSwapchainAndroidSurfaceKHR",
                 (PFN_xrVoidFunction *)&create_surface), "Android surface swapchain lookup")) return false;
    // The extension reserves the format, sample, face, array and mip counts.
    XrSwapchainCreateInfo chain = {.type = XR_TYPE_SWAPCHAIN_CREATE_INFO, .width = (uint32_t)width,
                                   .height = (uint32_t)height, .usageFlags = XR_SWAPCHAIN_USAGE_SAMPLED_BIT};
    if (!checked(m, create_surface(m->session, &chain, &m->chain, &m->surface), "Android surface swapchain")) return false;
    if (!update_movie_layers(m, m->local)) return false;
    if (m->subtitle_distance > 0) {
        uint32_t scale = props.graphicsProperties.maxSwapchainImageWidth / 16;
        if (props.graphicsProperties.maxSwapchainImageHeight / 9 < scale) scale = props.graphicsProperties.maxSwapchainImageHeight / 9;
        if (scale > 80) scale = 80;
        if (!scale) return fail(m, "The headset cannot fit a subtitle canvas");
        chain.width = 16 * scale;
        chain.height = 9 * scale;
        m->subtitle_width = chain.width;
        m->subtitle_height = chain.height;
        if (!m->shared_captions && !checked(m, create_surface(m->session, &chain, &m->subtitle_chain, &m->subtitle_surface), "Subtitle surface swapchain")) return false;
        if (!m->shared_captions && !mm_subtitle_layer(&m->subtitle_layer, m->local, m->subtitle_chain, m->subtitle_width, m->subtitle_height, m->subtitle_distance))
            return fail(m, "Cannot create the spatial subtitle layer");
    }
    uint32_t rows = MM_PANEL_HEIGHT + (m->shared_captions ? MM_PANEL_CAPTIONS : 0);
    uint32_t scale = props.graphicsProperties.maxSwapchainImageWidth / MM_PANEL_WIDTH;
    if (scale > props.graphicsProperties.maxSwapchainImageHeight / rows) scale = props.graphicsProperties.maxSwapchainImageHeight / rows;
    if (!scale) return fail(m, "The headset cannot fit the playback controls");
    m->panel_scale = scale > 2 ? 2 : (int)scale;
    chain.width = MM_PANEL_WIDTH * m->panel_scale;
    chain.height = rows * m->panel_scale;
    if (!checked(m, create_surface(m->session, &chain, &m->panel_chain, &m->panel_surface), "Playback control surface")) return false;
    ANativeWindow *panel = ANativeWindow_fromSurface(m->env, m->panel_surface);
    if (!panel) return fail(m, "Cannot open the playback control canvas");
    int configured = ANativeWindow_setBuffersGeometry(panel, chain.width, chain.height, WINDOW_FORMAT_RGBA_8888);
    ANativeWindow_release(panel);
    if (configured != 0) return fail(m, "Cannot enable playback control transparency");
    __android_log_print(ANDROID_LOG_INFO, "MMOpenXR", "%s: %dx%d, %u composition layers", props.systemName, width, height, m->layers.count);
    return true;
}

static void stop_feeding(struct movie *m)
{
    if (!m->feeding) return;
    (*m->env)->CallVoidMethod(m->env, m->activity, m->stop_video);
    check_jni(m, "Video stop");
    m->feeding = false;
    m->panel_menu = false;
    m->capture = 0;
    m->panel_command = MM_MOVIE_NONE;
}

static bool clear_subtitles(struct movie *m)
{
    if (!m->subtitle_surface) return true;
    ANativeWindow *window = ANativeWindow_fromSurface(m->env, m->subtitle_surface);
    if (!window) return fail(m, "Cannot open the subtitle canvas");
    ANativeWindow_Buffer buffer;
    bool ok = ANativeWindow_setBuffersGeometry(window, m->subtitle_width, m->subtitle_height, WINDOW_FORMAT_RGBA_8888) == 0 &&
              ANativeWindow_lock(window, &buffer, NULL) == 0;
    if (ok) {
        ok = buffer.format == WINDOW_FORMAT_RGBA_8888 && buffer.width == m->subtitle_width && buffer.height == m->subtitle_height;
        if (ok) memset(buffer.bits, 0, (size_t)buffer.stride * buffer.height * 4);
        if (ANativeWindow_unlockAndPost(window) != 0) ok = false;
    }
    ANativeWindow_release(window);
    return ok || fail(m, "Cannot initialize a transparent subtitle frame");
}

static bool center_screen(struct movie *m, XrTime time)
{
    XrSpace next = XR_NULL_HANDLE;
    if (!checked(m, mm_center_movie_space(m->session, m->head, m->local, time, &next), "Screen positioning")) return false;
    if (next) {
        if (m->screen) xrDestroySpace(m->screen);
        m->screen = next;
        m->cancel_capture = true;
        m->recenter = false;
        if (!update_movie_layers(m, next)) return false;
        m->subtitle_layer.space = next;
    }
    return true;
}

static bool session_state(struct movie *m, XrSessionState state, bool *exit)
{
    m->visible = state == XR_SESSION_STATE_VISIBLE || state == XR_SESSION_STATE_FOCUSED;
    m->focused = state == XR_SESSION_STATE_FOCUSED;
    if (!m->focused) {
        m->actions.synchronized = false;
        m->panel_command = MM_MOVIE_NONE;
        m->cancel_capture = true;
    }
    if (!m->visible) {
        stop_feeding(m);
        mm_stop_passthrough(&m->room);
        m->room_interrupted = false;
    }
    if (state == XR_SESSION_STATE_READY && !m->running) {
        XrSessionBeginInfo begin = {.type = XR_TYPE_SESSION_BEGIN_INFO,
                                    .primaryViewConfigurationType = XR_VIEW_CONFIGURATION_TYPE_PRIMARY_STEREO};
        m->running = checked(m, xrBeginSession(m->session, &begin), "Session start");
        return m->running;
    }
    if (state == XR_SESSION_STATE_STOPPING && m->running) {
        m->running = false;
        return checked(m, xrEndSession(m->session), "Session stop");
    }
    if (state == XR_SESSION_STATE_EXITING || state == XR_SESSION_STATE_LOSS_PENDING) *exit = true;
    return true;
}

// Keep these input bits in sync with QuestControls. A single hand owns an active drag.
enum panel_event { HIT = 1, DOWN = 2, HELD = 4, UP = 8, WAKE = 16, BACK = 32, CANCEL = 64,
                   SUPPORTS_ROOM = 128, ROOM = 256, SUPPORTS_DEPTH = 512, DEPTH = 1024, SPATIAL = 2048 };
enum panel_result { DISPLAY = 1, SUBMENU = 2, CENTER = 4, BACKGROUND = 8, CONVERT = 16 };

static bool draw_panel(struct movie *m, XrTime time, bool wake, bool back, bool *display)
{
    float distance = m->layout.projection <= MM_CYLINDER ? m->layout.distance_metres : 2.0f;
    if (!mm_control_layer(&m->panel_layer, m->screen, m->panel_chain, m->panel_scale, distance,
                          m->shared_captions ? m->subtitle_distance : 0))
        return fail(m, "Invalid control panel geometry");
    int flags = (wake ? WAKE : 0) | (back ? BACK : 0) | (m->room_supported ? SUPPORTS_ROOM : 0) |
        (m->room_requested ? ROOM : 0) | (m->depth ? SUPPORTS_DEPTH : 0) | (m->depth_active ? DEPTH : 0) |
        (m->subtitle_distance > 0 ? SPATIAL : 0);
    XrVector2f point = {0};
    if (m->cancel_capture || !m->focused || !m->actions.synchronized) {
        m->capture = 0;
        m->cancel_capture = false;
        flags |= CANCEL;
    } else {
        struct mm_pointer rays[2];
        XrVector2f coords[2] = {0};
        bool hit[2];
        for (int i = 0; i < 2; ++i) {
            XrResult result = mm_pointer_input(m->session, &m->actions, i, m->screen, time, &rays[i]);
            if (result != XR_SUCCESS) {
                if (!checked(m, result, "Playback pointer")) return false;
                m->actions.synchronized = false;
                m->cancel_capture = true;
                flags |= CANCEL;
                break;
            }
            hit[i] = rays[i].tracked && mm_panel_hit(&m->panel_layer, rays[i].pose, &coords[i]);
        }
        if (!(flags & CANCEL)) {
            int hand = m->capture - 1;
            if (hand < 0) {
                hand = rays[1].pressed ? 1 : rays[0].pressed ? 0 : hit[1] ? 1 : 0;
                if (rays[hand].pressed) m->capture = hand + 1;
            }
            point = coords[hand];
            if (hit[hand]) flags |= HIT;
            if (rays[hand].pressed) flags |= DOWN;
            if (rays[hand].held) flags |= HELD;
            if (rays[hand].released && m->capture) flags |= UP;
            if (m->capture && !rays[hand].held) {
                if (!rays[hand].released) flags |= CANCEL;
                m->capture = 0;
            }
        }
        XrVector2f l = m->actions.left, r = m->actions.right;
        if (fabsf(l.x) > 0.2f || fabsf(l.y) > 0.2f || fabsf(r.x) > 0.2f || fabsf(r.y) > 0.2f) flags |= WAKE;
    }
    jint result = (*m->env)->CallIntMethod(m->env, m->activity, m->draw_panel, m->panel_surface, point.x, point.y, flags);
    if (!check_jni(m, "Drawing playback controls")) return false;
    *display = (result & DISPLAY) != 0;
    m->panel_menu = (result & SUBMENU) != 0;
    if (result & CENTER) m->panel_command = MM_MOVIE_CENTER;
    if (result & BACKGROUND) m->panel_command = MM_MOVIE_BACKGROUND;
    if (result & CONVERT) m->panel_command = MM_MOVIE_DEPTH;
    return true;
}

static bool play(struct movie *m)
{
    bool exit = false;
    while (!exit) {
        XrEventDataBuffer event = {.type = XR_TYPE_EVENT_DATA_BUFFER};
        XrResult result;
        while ((result = xrPollEvent(m->instance, &event)) == XR_SUCCESS) {
            if (event.type == XR_TYPE_EVENT_DATA_INSTANCE_LOSS_PENDING) return fail(m, "The headset runtime disconnected");
            if (event.type == XR_TYPE_EVENT_DATA_PASSTHROUGH_STATE_CHANGED_FB && m->room.feature) {
                XrPassthroughStateChangedFlagsFB flags = ((const XrEventDataPassthroughStateChangedFB *)&event)->flags;
                if (flags & XR_PASSTHROUGH_STATE_CHANGED_NON_RECOVERABLE_ERROR_BIT_FB)
                    return fail(m, "The headset stopped color passthrough");
                if (flags & XR_PASSTHROUGH_STATE_CHANGED_RECOVERABLE_ERROR_BIT_FB) m->room_interrupted = true;
                if (flags & XR_PASSTHROUGH_STATE_CHANGED_RESTORED_ERROR_BIT_FB) m->room_interrupted = false;
                if (flags & XR_PASSTHROUGH_STATE_CHANGED_REINIT_REQUIRED_BIT_FB) {
                    mm_stop_passthrough(&m->room);
                    m->room_interrupted = false;
                }
            }
            if (event.type == XR_TYPE_EVENT_DATA_SESSION_STATE_CHANGED &&
                !session_state(m, ((const XrEventDataSessionStateChanged *)&event)->state, &exit)) return false;
            event = (XrEventDataBuffer){.type = XR_TYPE_EVENT_DATA_BUFFER};
        }
        if (!checked(m, result, "Runtime events")) return false;
        if (exit) break;
        enum mm_movie_command command;
        if (!checked(m, mm_read_movie_actions(m->session, &m->actions, m->focused && !m->requested_exit, &command),
                     "Controller input")) return false;
        if (command == MM_MOVIE_NONE && m->focused) command = m->panel_command;
        m->panel_command = MM_MOVIE_NONE;
        bool back = command == MM_MOVIE_LEAVE && m->panel_menu;
        if (back) command = MM_MOVIE_NONE;
        if (command == MM_MOVIE_CENTER) m->recenter = true;
        if (command == MM_MOVIE_DEPTH) {
            m->depth_active = !m->depth_active;
            if (!update_movie_layers(m, m->screen ? m->screen : m->local)) return false;
        }
        if (command == MM_MOVIE_BACKGROUND) {
            if (!m->room_supported) {
                __android_log_print(ANDROID_LOG_INFO, "MMOpenXR", "Ignoring background toggle: color passthrough unavailable");
            } else {
                m->room_requested = !m->room_requested;
                if (!m->room_requested) {
                    mm_stop_passthrough(&m->room);
                    m->room_interrupted = false;
                }
            }
        }
        bool leave = command == MM_MOVIE_LEAVE;
        if (!leave) {
            jboolean java_exit = (*m->env)->CallBooleanMethod(m->env, m->activity, m->should_exit, (jboolean)(command == MM_MOVIE_TOGGLE));
            if (!check_jni(m, "Playback status check")) return false;
            leave = java_exit != JNI_FALSE;
        }
        if (leave) {
            stop_feeding(m);
            if (!m->running) break;
            if (!m->requested_exit && !checked(m, xrRequestExitSession(m->session), "Exit request")) return false;
            m->requested_exit = true;
        }
        if (!m->running) { nanosleep(&(const struct timespec){.tv_nsec = 10000000}, NULL); continue; }
        if (m->visible && m->room_requested && !m->room.feature && !m->requested_exit &&
            !checked(m, mm_start_passthrough(m->instance, m->session, &m->room), "Color passthrough")) return false;
        XrFrameState frame = {.type = XR_TYPE_FRAME_STATE};
        XrFrameWaitInfo wait = {.type = XR_TYPE_FRAME_WAIT_INFO};
        XrFrameBeginInfo begin = {.type = XR_TYPE_FRAME_BEGIN_INFO};
        if (!checked(m, xrWaitFrame(m->session, &wait, &frame), "Frame wait") ||
            !checked(m, xrBeginFrame(m->session, &begin), "Frame start")) return false;
        bool position_ok = !m->visible || !frame.shouldRender || (m->screen && !m->recenter) ||
                           center_screen(m, frame.predictedDisplayTime);
        if (position_ok && m->screen && m->visible && frame.shouldRender && !m->requested_exit &&
            mm_adjust_movie(&m->layout, &m->subtitle_distance, !m->depth || m->depth_active, command == MM_MOVIE_SWAP,
                            m->actions.left, m->actions.right, m->actions.moving_captions, frame.predictedDisplayPeriod)) {
            position_ok = update_movie_layers(m, m->screen);
            if (position_ok && m->subtitle_chain &&
                !mm_subtitle_layer(&m->subtitle_layer, m->screen, m->subtitle_chain,
                                   m->subtitle_width, m->subtitle_height, m->subtitle_distance))
                position_ok = fail(m, "Cannot reposition the spatial subtitles");
        }
        if (position_ok && m->screen && m->visible && frame.shouldRender && !m->feeding && !m->requested_exit) {
            position_ok = clear_subtitles(m);
            if (position_ok) {
                (*m->env)->CallVoidMethod(m->env, m->activity, m->prepare_panel, (jboolean)m->shared_captions);
                position_ok = check_jni(m, "Playback controls setup");
            }
            if (position_ok) {
                jboolean started = (*m->env)->CallBooleanMethod(m->env, m->activity, m->start_video,
                    m->surface, m->subtitle_surface, (jint)m->subtitle_width, (jint)m->subtitle_height);
                if (!check_jni(m, "Video start")) position_ok = false;
                else m->feeding = started != JNI_FALSE;
            }
        }
        bool show = position_ok && frame.shouldRender && m->feeding;
        if (show && (m->depth || m->layout.projection >= MM_FISHEYE)) {
            jboolean presented = (*m->env)->CallBooleanMethod(m->env, m->activity, m->present_video, (jboolean)m->depth_active);
            if (!check_jni(m, "Movie presentation")) {
                position_ok = false;
                show = false;
            } else {
                show = presented != JNI_FALSE;
            }
        }
        bool panel_visible = false;
        if (show && !draw_panel(m, frame.predictedDisplayTime, command != MM_MOVIE_NONE, back, &panel_visible))
            position_ok = show = false;
        const XrCompositionLayerBaseHeader *layers[5];
        uint32_t layer_count = mm_frame_layers(&m->layers, m->room_interrupted ? NULL : &m->room.layer,
            m->subtitle_chain ? &m->subtitle_layer : NULL, show, layers);
        if (show && panel_visible) layers[layer_count++] = (const XrCompositionLayerBaseHeader *)&m->panel_layer;
        XrFrameEndInfo end = {.type = XR_TYPE_FRAME_END_INFO, .displayTime = frame.predictedDisplayTime,
            .environmentBlendMode = m->blend, .layerCount = layer_count, .layers = layer_count ? layers : NULL};
        if (!checked(m, xrEndFrame(m->session, &end), "Frame presentation")) return false;
        if (m->record_depth) {
            bool visible = m->focused && m->depth_active && show && m->feeding && !m->requested_exit;
            if (m->tracing_visible && !visible) ++m->trace_interruptions;
            m->tracing_visible = visible;
            if (visible) ++m->traced_frames;
            if (visible && frame.predictedDisplayTime - m->last_report >= 1000000000) {
                m->last_report = frame.predictedDisplayTime;
                (*m->env)->CallVoidMethod(m->env, m->activity, m->record_depth, m->traced_frames, m->trace_interruptions);
                if (!check_jni(m, "Depth trace")) return false;
            }
        }
        if (!position_ok) return false;
    }
    return true;
}

JNIEXPORT jboolean JNICALL Java_dev_mediamanager_playback_QuestActivity_probeDepth(JNIEnv *env, jclass type)
{
    (void)env;
    (void)type;
    VkInstance instance;
    VkPhysicalDevice gpu;
    if (mm_open_compute_gpu(&instance, &gpu) != VK_SUCCESS) return JNI_FALSE;
    struct mm_compute_device device;
    bool ok = mm_read_compute_device(instance, gpu, &device) == VK_SUCCESS && device.storage16 && device.android_buffer &&
              device.foreign_queue && device.ycbcr && device.swapchain && device.general_compute_family >= 0;
    vkDestroyInstance(instance, NULL);
    return ok;
}

JNIEXPORT jstring JNICALL Java_dev_mediamanager_playback_QuestActivity_probeCompute(JNIEnv *env, jclass type,
                                                                                   jobject buffer, jint width, jint height)
{
    (void)type;
    struct mm_compute_device device;
    VkInstance instance;
    VkPhysicalDevice gpu;
    VkResult result = mm_open_compute_gpu(&instance, &gpu);
    bool opened = result == VK_SUCCESS;
    if (opened) result = mm_read_compute_device(instance, gpu, &device);
    char text[VK_MAX_PHYSICAL_DEVICE_NAME_SIZE + 384];
    if (result != VK_SUCCESS) {
        snprintf(text, sizeof(text), "Vulkan compute query unavailable (%d)", (int)result);
    } else {
        char queue[24] = "none";
        if (device.compute_family >= 0) snprintf(queue, sizeof(queue), "%d", device.compute_family);
        snprintf(text, sizeof(text), "%s, FP16 arithmetic %s, 16-bit storage %s, compute-only queue family %s, Android hardware buffer extension %s",
                 device.properties.deviceName, device.arithmetic16 ? "yes" : "no", device.storage16 ? "yes" : "no",
                 queue, device.android_buffer ? "yes" : "no");
        if (buffer && device.android_buffer && device.properties.apiVersion >= VK_API_VERSION_1_1) {
            // The OpenXR loader also runs on API 24. HardwareBuffer entered the NDK in API 26.
            typedef struct AHardwareBuffer *(*from_java_fn)(JNIEnv *, jobject);
            from_java_fn from_java = (from_java_fn)dlsym(RTLD_DEFAULT, "AHardwareBuffer_fromHardwareBuffer");
            struct mm_buffer_import report = {.operation = "read Java hardware buffer"};
            int family = device.compute_family >= 0 ? device.compute_family : device.general_compute_family;
            struct AHardwareBuffer *native_buffer = from_java ? from_java(env, buffer) : NULL;
            if ((*env)->ExceptionCheck(env)) {
                (*env)->ExceptionDescribe(env);
                (*env)->ExceptionClear(env);
                native_buffer = NULL;
            }
            VkResult bound = !from_java ? VK_ERROR_EXTENSION_NOT_PRESENT
                : native_buffer ? mm_check_buffer_import(instance, gpu, family, native_buffer,
                    (uint32_t)width, (uint32_t)height, &report) : VK_ERROR_INVALID_EXTERNAL_HANDLE;
            size_t offset = strlen(text);
            if (bound == VK_SUCCESS)
                snprintf(text + offset, sizeof(text) - offset, ", sampled buffer %dx%d bound (Vulkan format %d, external 0x%llx, %llu bytes), %s compute sampler",
                    width, height, report.format, (unsigned long long)report.external_format, (unsigned long long)report.allocation_size,
                    report.ycbcr ? "YCbCr" : "RGB");
            else
                snprintf(text + offset, sizeof(text) - offset, ", sampled buffer %dx%d import failed at %s (%d, format %d, %llu bytes, memory types 0x%x)",
                    width, height, report.operation, bound, report.format, (unsigned long long)report.allocation_size, report.memory_types);
        }
    }
    if (opened) vkDestroyInstance(instance, NULL);
    return (*env)->NewStringUTF(env, text);
}

JNIEXPORT jstring JNICALL Java_dev_mediamanager_playback_QuestActivity_runMovie(
    JNIEnv *env, jobject activity, jint width, jint height, jfloat pixel_aspect, jint projection, jint packing, jboolean swap,
    jfloat width_metres, jfloat distance_metres, jfloat arc_degrees, jfloat convergence_degrees, jfloat subtitle_distance,
    jfloat projection_yaw, jfloat projection_pitch, jfloat projection_roll, jfloat lens_degrees, jboolean surroundings, jboolean tone_map,
    jboolean depth, jboolean trace_depth)
{
    struct movie m = {.env = env, .activity = activity, .room_requested = surroundings, .subtitle_distance = subtitle_distance,
        .tone_mapped = tone_map, .depth = depth, .depth_active = depth,
        .layout = {.width = width, .height = height, .pixel_aspect = pixel_aspect,
        .projection = projection, .packing = packing, .swap_eyes = swap, .width_metres = width_metres,
        .distance_metres = distance_metres, .arc_degrees = arc_degrees, .convergence_degrees = convergence_degrees,
        .projection_yaw = projection_yaw, .projection_pitch = projection_pitch, .projection_roll = projection_roll, .lens_degrees = lens_degrees}};
    jclass type = (*env)->GetObjectClass(env, activity);
    if (!type) return NULL;
    m.prepare_panel = (*env)->GetMethodID(env, type, "prepareControls", "(Z)V");
    if (!m.prepare_panel) return NULL;
    m.draw_panel = (*env)->GetMethodID(env, type, "drawControls", "(Landroid/view/Surface;FFI)I");
    if (!m.draw_panel) return NULL;
    m.start_video = (*env)->GetMethodID(env, type, "startVideo", "(Landroid/view/Surface;Landroid/view/Surface;II)Z");
    if (!m.start_video) return NULL;
    m.stop_video = (*env)->GetMethodID(env, type, "stopVideo", "()V");
    if (!m.stop_video) return NULL;
    m.present_video = (*env)->GetMethodID(env, type, "presentVideo", "(Z)Z");
    if (!m.present_video) return NULL;
    m.should_exit = (*env)->GetMethodID(env, type, "shouldExit", "(Z)Z");
    if (!m.should_exit) return NULL;
    if (depth && trace_depth) {
        m.record_depth = (*env)->GetMethodID(env, type, "recordDepth", "(JJ)V");
        if (!m.record_depth) return NULL;
    }
    JavaVM *vm = NULL;
    if ((*env)->GetJavaVM(env, &vm) != JNI_OK) return (*env)->NewStringUTF(env, "The Java VM is unavailable");
    if (open_movie(&m, vm)) play(&m);
    stop_feeding(&m);
    mm_stop_passthrough(&m.room);
    if (m.panel_chain) xrDestroySwapchain(m.panel_chain);
    for (int i = 0; i < 2; i++) if (m.actions.hands[i].aim) xrDestroySpace(m.actions.hands[i].aim);
    if (m.subtitle_chain) xrDestroySwapchain(m.subtitle_chain);
    if (m.chain) xrDestroySwapchain(m.chain);
    if (m.screen) xrDestroySpace(m.screen);
    if (m.head) xrDestroySpace(m.head);
    if (m.local) xrDestroySpace(m.local);
    if (m.session) xrDestroySession(m.session);
    if (m.actions.set) xrDestroyActionSet(m.actions.set);
    if (m.instance) xrDestroyInstance(m.instance);
    if (m.egl_initialized) {
        eglMakeCurrent(m.display, EGL_NO_SURFACE, EGL_NO_SURFACE, EGL_NO_CONTEXT);
        if (m.pbuffer != EGL_NO_SURFACE) eglDestroySurface(m.display, m.pbuffer);
        if (m.context != EGL_NO_CONTEXT) eglDestroyContext(m.display, m.context);
        eglTerminate(m.display);
    }
    eglReleaseThread();
    return m.error[0] ? (*env)->NewStringUTF(env, m.error) : NULL;
}
