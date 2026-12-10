// Exercise the file-local decoder hand-off through the public libmpv API.
#include <mpv/client.h>
#include <assert.h>
#include <math.h>
#include <stdbool.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

void check_presented_mask(mpv_handle *p, const char **scene, const char *reference_path, bool mirrored);

static bool property_is(mpv_handle *p, const char *name, const char *expected)
{
    char *value = mpv_get_property_string(p, name);
    bool match = value && strcmp(value, expected) == 0;
    mpv_free(value);
    return match;
}

static void restart(mpv_handle *p, double expected_pts)
{
    int64_t deadline = mpv_get_time_us(p) + 20000000;
    for (;;) {
        mpv_event *e = mpv_wait_event(p, 0.1);
        assert(e->event_id != MPV_EVENT_END_FILE && mpv_get_time_us(p) < deadline);
        if (e->event_id == MPV_EVENT_PLAYBACK_RESTART)
            break;
    }
    double pts = 0;
    assert(mpv_get_property(p, "time-pos", MPV_FORMAT_DOUBLE, &pts) >= 0);
    assert(fabs(pts - expected_pts) < 0.1 && property_is(p, "pause", "yes"));
}

static void check_rollback(mpv_handle *p, const char *copy)
{
    int64_t deadline = mpv_get_time_us(p) + 20000000;
    do {
        restart(p, 3.0);
        assert(mpv_get_time_us(p) < deadline);
    } while (!property_is(p, "hwdec-current", copy) || !property_is(p, "foreground-mask-available", "no"));
    assert(property_is(p, "hwdec", copy));
}

int main(int argc, char **argv)
{
    assert(argc == 9); // movie, graph, GPU API, copy-back, direct, require-hardware, two CPU references
    FILE *f = fopen(argv[2], "rb");
    assert(f && !fseek(f, 0, SEEK_END));
    long length = ftell(f);
    assert(length > 0);
    rewind(f);
    char *graph = calloc((size_t)length + 1, 1);
    assert(graph && fread(graph, 1, length, f) == (size_t)length);
    fclose(f);
    mpv_handle *p = mpv_create();
    assert(p);
    assert(mpv_set_option_string(p, "config", "no") >= 0);
    assert(mpv_set_option_string(p, "audio", "no") >= 0);
    assert(mpv_set_option_string(p, "vo", "gpu-next") >= 0);
    assert(mpv_set_option_string(p, "gpu-api", argv[3]) >= 0);
    assert(mpv_set_option_string(p, "d3d11-output-mode", "composition") >= 0);
    assert(mpv_set_option_string(p, "d3d11-composition-size", "256x144") >= 0);
    assert(mpv_set_option_string(p, "d3d11-output-format", "rgba8") >= 0);
    assert(mpv_set_option_string(p, "gpu-sw", "yes") >= 0);
    assert(mpv_set_option_string(p, "hwdec", argv[4]) >= 0);
    assert(mpv_initialize(p) >= 0);
    assert(mpv_command(p, (const char *[]){"loadfile", argv[1], "replace", "-1", "pause=yes,start=1", NULL}) >= 0);
    restart(p, 1.0);
    bool copy = strcmp(argv[4], "no") && property_is(p, "hwdec-current", argv[4]);
    bool upgrade = copy && property_is(p, "foreground-mask-available", "yes");
    if (!upgrade) {
        printf("Hardware interop unavailable for %s; checking software-decoded movie on the GPU\n", argv[4]);
        assert(!strcmp(argv[6], "optional"));
        if (copy) {
            assert(mpv_set_property_string(p, "hwdec", "no") >= 0);
            restart(p, 1.0);
        }
    }
    char *entry = mpv_get_property_string(p, "playlist/0/id");
    assert(entry);
    const char *configure[] = {"foreground-mask", entry, "configure", graph, "256", "144",
        "256", "144", "0", "10", "0.5", "1.5", "1", NULL};
    const char *scene[] = {"foreground-mask", entry, "scene",
        "[Script Info]\nScriptType: v4.00+\nPlayResX: 256\nPlayResY: 144\n"
        "[Events]\nFormat: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\n"
        "Dialogue: 0,0:00:00.00,0:00:05.00,Default,,0,0,0,,"
        "{\\an7\\pos(0,0)\\bord0\\shad0\\1c&HFF00FF&\\p1}m 0 0 l 256 0 256 144 0 144\n", NULL};
    assert(mpv_command(p, configure) >= 0);
    assert(mpv_command(p, scene) >= 0);
    if (upgrade) {
        restart(p, 1.0);
        assert(property_is(p, "hwdec-current", argv[5]) && property_is(p, "foreground-mask-available", "yes"));
    }
    check_presented_mask(p, scene, argv[7], false);
    assert(mpv_command(p, (const char *[]){"seek", "3", "absolute+exact", NULL}) >= 0);
    restart(p, 3.0);
    check_presented_mask(p, scene, argv[8], true);
    assert(mpv_command(p, (const char *[]){"foreground-mask", entry, "clear", NULL}) >= 0);
    if (upgrade) {
        restart(p, 3.0);
        assert(property_is(p, "hwdec-current", argv[4]) && property_is(p, "hwdec", argv[4]));
        // Configuration rejection and a later GPU dispatch failure must each restore the decoder.
        configure[4] = "0";
        assert(mpv_command(p, configure) >= 0);
        check_rollback(p, argv[4]);
        assert(mpv_command(p, (const char *[]){"foreground-mask", entry, "clear", NULL}) >= 0);
        configure[4] = "256";
        configure[3] = "//!HOOK MAIN\n//!BIND HOOKED\nvec4 hook() { return undefinedTestFunction(); }\n";
        assert(mpv_command(p, configure) >= 0);
        assert(mpv_command(p, scene) >= 0);
        check_rollback(p, argv[4]);
        printf("%s -> %s -> %s; configuration and GPU dispatch failures restored the paused movie at 3s\n",
               argv[4], argv[5], argv[4]);
    }
    mpv_free(entry);
    mpv_terminate_destroy(p);
    free(graph);
}
