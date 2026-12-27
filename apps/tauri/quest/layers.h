#pragma once

#include <stdbool.h>
#include <openxr/openxr.h>

enum mm_projection { MM_FLAT, MM_CYLINDER, MM_180, MM_360, MM_FISHEYE, MM_CUBEMAP, MM_EAC, MM_CUBEMAP_1X6 };
enum mm_packing { MM_MONO, MM_FULL_SBS, MM_HALF_SBS, MM_FULL_TAB, MM_HALF_TAB };

struct mm_movie_layout {
    int width, height;
    float pixel_aspect;
    enum mm_projection projection;
    enum mm_packing packing;
    bool swap_eyes;
    float width_metres, distance_metres, arc_degrees, convergence_degrees;
    float projection_yaw, projection_pitch, projection_roll;
    float lens_degrees;
    bool subtitle_bar;
};

struct mm_movie_layers {
    union {
        XrCompositionLayerQuad quad;
        XrCompositionLayerCylinderKHR cylinder;
        XrCompositionLayerEquirect2KHR sphere;
    } eyes[2];
    XrCompositionLayerSettingsFB quality;
    const XrCompositionLayerBaseHeader *layers[2];
    uint32_t count;
};

bool mm_movie_layers(struct mm_movie_layers *out, XrSpace space, XrSwapchain chain,
                     const struct mm_movie_layout *layout, bool sharpen);
bool mm_adjust_movie(struct mm_movie_layout *layout, float *subtitle_distance, bool stereo,
                     bool swap, XrVector2f left, XrVector2f right, bool captions, XrDuration period);
bool mm_subtitle_layer(XrCompositionLayerQuad *out, XrSpace space, XrSwapchain chain,
                       int width, int height, float distance);
uint32_t mm_frame_layers(const struct mm_movie_layers *movie, const XrCompositionLayerPassthroughFB *room,
                         const XrCompositionLayerQuad *subtitles, bool visible, const XrCompositionLayerBaseHeader *out[4]);

enum { MM_PANEL_WIDTH = 1152, MM_PANEL_HEIGHT = 240, MM_PANEL_CAPTIONS = 648 };
bool mm_combine_panel(uint32_t limit, uint32_t movie_layers, bool subtitles, bool room);
bool mm_control_layer(XrCompositionLayerQuad *out, XrSpace space, XrSwapchain chain, int scale,
                      float movie_distance, float shared_subtitle_distance);
bool mm_panel_hit(const XrCompositionLayerQuad *panel, XrPosef aim, XrVector2f *point);
