#pragma once

struct wl_display;
struct wl_surface;

/* The GUI owns both Wayland objects and unregisters the VO before freeing this host. */
struct mm_wayland_host {
    struct wl_display *display;
    struct wl_surface *surface;
    void (*size)(struct mm_wayland_host *, int *width, int *height);
    void (*listen)(struct mm_wayland_host *, void (*wake)(void *), void *context);
};
