#include <gtk/gtk.h>
#include <gdk/gdkwayland.h>
#include <string.h>
#include <wayland-client.h>
#include "../../playback/wayland/surface.h"

struct video_surface {
    struct mm_wayland_host host;
    struct wl_subsurface *role;
    GtkWidget *owner;
    GMutex lock;
    int width, height;
    void (*wake)(void *);
    void *context;
};

static void get_size(struct mm_wayland_host *host, int *width, int *height)
{
    struct video_surface *video = (void *)host;
    g_mutex_lock(&video->lock);
    *width = video->width;
    *height = video->height;
    g_mutex_unlock(&video->lock);
}

static void listen_resize(struct mm_wayland_host *host, void (*wake)(void *), void *context)
{
    struct video_surface *video = (void *)host;
    g_mutex_lock(&video->lock);
    video->wake = wake;
    video->context = context;
    g_mutex_unlock(&video->lock);
}

static void update_size(GtkWidget *widget, void *unused, struct video_surface *video)
{
    GdkWindow *window = gtk_widget_get_window(widget);
    if (!window) return;
    int scale = MAX(1, gtk_widget_get_scale_factor(widget));
    int width = MAX(1, gdk_window_get_width(window)) * scale;
    int height = MAX(1, gdk_window_get_height(window)) * scale;
    wl_surface_set_buffer_scale(video->host.surface, scale);
    g_mutex_lock(&video->lock);
    if (video->width != width || video->height != height) {
        video->width = width;
        video->height = height;
        if (video->wake) video->wake(video->context);
    }
    g_mutex_unlock(&video->lock);
}

static void global(void *data, struct wl_registry *registry, uint32_t name, const char *interface, uint32_t version)
{
    if (strcmp(interface, wl_subcompositor_interface.name) == 0)
        *(struct wl_subcompositor **)data = wl_registry_bind(registry, name, &wl_subcompositor_interface, 1);
}

static void removed(void *data, struct wl_registry *registry, uint32_t name) {}

struct mm_wayland_host *mm_wayland_create(GtkWidget *owner)
{
    GdkDisplay *gdk = gtk_widget_get_display(owner);
    gtk_widget_realize(owner);
    GdkWindow *window = gtk_widget_get_window(owner);
    if (!window || !GDK_IS_WAYLAND_WINDOW(window)) return NULL;
    struct wl_surface *parent = gdk_wayland_window_get_wl_surface(window);
    struct wl_display *display = gdk_wayland_display_get_wl_display(gdk);
    struct wl_compositor *compositor = gdk_wayland_display_get_wl_compositor(gdk);
    if (!parent || !compositor) return NULL;
    struct wl_event_queue *queue = wl_display_create_queue(display);
    if (!queue) return NULL;
    struct wl_display *wrapper = wl_proxy_create_wrapper(display);
    if (!wrapper) { wl_event_queue_destroy(queue); return NULL; }
    wl_proxy_set_queue((struct wl_proxy *)wrapper, queue);
    struct wl_registry *registry = wl_display_get_registry(wrapper);
    wl_proxy_wrapper_destroy(wrapper);
    if (!registry) { wl_event_queue_destroy(queue); return NULL; }
    struct wl_subcompositor *sub = NULL;
    const struct wl_registry_listener listener = { global, removed };
    wl_registry_add_listener(registry, &listener, &sub);
    int result = wl_display_roundtrip_queue(display, queue);
    wl_registry_destroy(registry);
    if (sub) wl_proxy_set_queue((struct wl_proxy *)sub, NULL);
    wl_event_queue_destroy(queue);
    if (result < 0 || !sub) {
        if (sub) wl_subcompositor_destroy(sub);
        return NULL;
    }
    struct wl_surface *surface = wl_compositor_create_surface(compositor);
    if (!surface) {
        wl_subcompositor_destroy(sub);
        return NULL;
    }
    struct wl_subsurface *role = wl_subcompositor_get_subsurface(sub, surface, parent);
    wl_subcompositor_destroy(sub);
    if (!role) {
        wl_surface_destroy(surface);
        return NULL;
    }
    struct video_surface *video = g_new0(struct video_surface, 1);
    video->host = (struct mm_wayland_host){display, surface, get_size, listen_resize};
    video->role = role;
    wl_subsurface_place_below(video->role, parent);
    wl_subsurface_set_desync(video->role);
    struct wl_region *empty = wl_compositor_create_region(compositor);
    if (empty) {
        wl_surface_set_input_region(video->host.surface, empty);
        wl_region_destroy(empty);
    }
    cairo_region_t *transparent = cairo_region_create();
    gdk_window_set_opaque_region(window, transparent);
    cairo_region_destroy(transparent);
    video->owner = g_object_ref(owner);
    g_mutex_init(&video->lock);
    update_size(owner, NULL, video);
    g_signal_connect_after(owner, "size-allocate", G_CALLBACK(update_size), video);
    g_signal_connect(owner, "notify::scale-factor", G_CALLBACK(update_size), video);
    gtk_widget_queue_draw(owner);
    return &video->host;
}

void mm_wayland_destroy(struct mm_wayland_host *host)
{
    struct video_surface *video = (void *)host;
    g_signal_handlers_disconnect_by_data(video->owner, video);
    wl_subsurface_destroy(video->role);
    wl_surface_destroy(host->surface);
    wl_display_flush(host->display);
    g_object_unref(video->owner);
    g_mutex_clear(&video->lock);
    g_free(video);
}
