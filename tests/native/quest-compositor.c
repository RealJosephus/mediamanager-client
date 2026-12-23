// SPDX-License-Identifier: GPL-3.0-or-later
// Read the Monado XCB target after xrEndFrame. Sampling the Vulkan input alone
// cannot detect a missing layer, a wrong eye mask or an opaque caption canvas.
#include "quest-compositor.h"
#include <X11/Xlib.h>
#include <X11/Xutil.h>
#include <assert.h>
#include <stdio.h>
#include <stdlib.h>

static Window target(Display *display, unsigned *width, unsigned *height)
{
    Window root = DefaultRootWindow(display), parent, *children, window = None;
    unsigned count;
    assert(XQueryTree(display, root, &root, &parent, &children, &count));
    for (unsigned i = 0; i < count; ++i) {
        XWindowAttributes attr;
        if (!XGetWindowAttributes(display, children[i], &attr) || attr.class != InputOutput ||
            attr.map_state != IsViewable || attr.width < 320 || attr.height < 160) continue;
        if ((unsigned)(attr.width * attr.height) <= *width * *height) continue;
        window = children[i];
        *width = (unsigned)attr.width;
        *height = (unsigned)attr.height;
    }
    if (children) XFree(children);
    return window;
}

static bool measure(XImage *frame, bool swapped, struct composed_eye eyes[2], unsigned char *rgb)
{
    assert(frame->red_mask == 0xff0000 && frame->green_mask == 0xff00 && frame->blue_mask == 0xff);
    eyes[0] = eyes[1] = (struct composed_eye){0};
    int half = frame->width / 2;
    for (int y = 0; y < frame->height; ++y) {
        for (int x = 0; x < frame->width; ++x) {
            unsigned long pixel = XGetPixel(frame, x, y);
            int r = (pixel >> 16) & 255, g = (pixel >> 8) & 255, b = pixel & 255;
            *rgb++ = r;
            *rgb++ = g;
            *rgb++ = b;
            bool right = x >= half;
            struct composed_eye *view = &eyes[right];
            int primary = right == swapped ? r : b;
            int other = right == swapped ? b : r;
            if (primary > 175 && other < 40 && g < 40) {
                ++view->movie;
                view->movie_x += x % half;
            } else if (other > 175 && primary < 40 && g < 40) {
                ++view->opposite;
            } else if (g > 175 && r < 40 && b < 40) {
                ++view->panel;
                view->panel_y += y;
            } else if (g > 40 && abs(g - other) < 16 && primary > other + 20) {
                // A translucent white glyph must retain the eye's base color.
                ++view->caption;
                view->caption_x += x % half;
                view->caption_y += y;
            }
        }
    }
    bool ok = true;
    for (int i = 0; i < 2; ++i) {
        struct composed_eye *eye = &eyes[i];
        if (eye->movie) eye->movie_x /= eye->movie * (double)half;
        if (eye->caption) {
            eye->caption_x /= eye->caption * (double)half;
            eye->caption_y /= eye->caption * (double)frame->height;
        }
        if (eye->panel) eye->panel_y /= eye->panel * (double)frame->height;
        if (eye->movie < (unsigned)(half * frame->height / 40) || eye->opposite > eye->movie / 100 ||
            eye->caption < 50 || eye->panel < 100 || eye->panel_y < eye->caption_y + 0.02) ok = false;
    }
    return ok;
}

static void record(const unsigned char *rgb, unsigned width, unsigned height, int angle, bool swapped,
                   const struct composed_eye eyes[2], bool matched)
{
    const char *path = getenv("MM_MONADO_CAPTURE");
    assert(path);
    char file[4096];
    int n = snprintf(file, sizeof(file), "%s/eyes-%d-%d.ppm", path, angle + 2, swapped);
    assert(n > 0 && (size_t)n < sizeof(file));
    FILE *image = fopen(file, "wb");
    assert(image);
    fprintf(image, "P6\n%u %u\n255\n", width, height);
    assert(fwrite(rgb, 3, width * height, image) == width * height);
    assert(fclose(image) == 0);
    n = snprintf(file, sizeof(file), "%s/eyes.csv", path);
    assert(n > 0 && (size_t)n < sizeof(file));
    FILE *data = fopen(file, "a");
    assert(data);
    for (int i = 0; i < 2; ++i) {
        const struct composed_eye *eye = &eyes[i];
        fprintf(data, "%d,%d,%d,%u,%u,%u,%u,%u,%u,%.6f,%.6f,%.6f,%.6f,%d\n",
                angle, swapped, i, width, height, eye->movie, eye->opposite, eye->caption, eye->panel,
                eye->movie_x, eye->caption_x, eye->caption_y, eye->panel_y, matched);
        fprintf(stderr, "Monado %d degrees swap=%d eye=%d movie=%u other=%u caption=%u panel=%u x=%.4f caption=(%.4f,%.4f) panelY=%.4f\n",
                angle, swapped, i, eye->movie, eye->opposite, eye->caption, eye->panel,
                eye->movie_x, eye->caption_x, eye->caption_y, eye->panel_y);
    }
    assert(fclose(data) == 0);
}

void check_compositor_output(XrSession session, const XrCompositionLayerBaseHeader **layers, uint32_t count,
                             int angle, bool swapped, struct composed_eye eyes[2])
{
    Display *display = XOpenDisplay(NULL);
    assert(display);
    unsigned width = 0, height = 0;
    Window window = target(display, &width, &height);
    assert(window != None && width % 2 == 0);
    unsigned char *pixels = malloc(3u * width * height);
    assert(pixels);
    bool matched = false;
    // The XCB presentation can lag the submitted frame. Every case reverses
    // both eye colors, so a previous image can never satisfy the next case.
    for (int attempt = 0; !matched && attempt < 60; ++attempt) {
        XrFrameState state = {.type = XR_TYPE_FRAME_STATE};
        XrFrameWaitInfo wait = {.type = XR_TYPE_FRAME_WAIT_INFO};
        XrFrameBeginInfo begin = {.type = XR_TYPE_FRAME_BEGIN_INFO};
        assert(xrWaitFrame(session, &wait, &state) == XR_SUCCESS && state.shouldRender);
        assert(xrBeginFrame(session, &begin) == XR_SUCCESS);
        XrFrameEndInfo end = {.type = XR_TYPE_FRAME_END_INFO, .displayTime = state.predictedDisplayTime,
            .environmentBlendMode = XR_ENVIRONMENT_BLEND_MODE_OPAQUE, .layerCount = count, .layers = layers};
        assert(xrEndFrame(session, &end) == XR_SUCCESS);
        XImage *image = XGetImage(display, window, 0, 0, width, height, AllPlanes, ZPixmap);
        assert(image);
        matched = measure(image, swapped, eyes, pixels);
        XDestroyImage(image);
    }
    record(pixels, width, height, angle, swapped, eyes, matched);
    free(pixels);
    XCloseDisplay(display);
    assert(matched);
}
