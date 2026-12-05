#include <mpv/client.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>

static void check(int result, const char *operation) {
    if (result < 0) {
        fprintf(stderr, "%s: %s\n", operation, mpv_error_string(result));
        exit(1);
    }
}

static void wait_for(mpv_handle *player, mpv_event_id wanted) {
    struct timespec start, now;
    clock_gettime(CLOCK_MONOTONIC, &start);
    do {
        const mpv_event *event = mpv_wait_event(player, 0.5);
        if (event->event_id == MPV_EVENT_END_FILE) {
            const mpv_event_end_file *end = event->data;
            if (wanted != MPV_EVENT_END_FILE || end->reason != MPV_END_FILE_REASON_EOF) {
                fprintf(stderr, "Unexpected end of file: reason %d, %s\n", end->reason, mpv_error_string(end->error));
                exit(1);
            }
        }
        if (event->event_id == wanted) return;
        clock_gettime(CLOCK_MONOTONIC, &now);
    } while (now.tv_sec - start.tv_sec < 15);
    fprintf(stderr, "Timed out waiting for %s\n", mpv_event_name(wanted));
    exit(1);
}

static int64_t integer(mpv_handle *player, const char *name) {
    int64_t value = 0;
    check(mpv_get_property(player, name, MPV_FORMAT_INT64, &value), name);
    return value;
}

int main(int argc, char **argv) {
    if (argc != 2) return 2;
    mpv_handle *player = mpv_create();
    if (!player) return 1;
    check(mpv_set_option_string(player, "vo", "null"), "video output");
    check(mpv_set_option_string(player, "ao", "null"), "audio output");
    check(mpv_set_option_string(player, "pause", "yes"), "initial pause");
    check(mpv_initialize(player), "initialize");
    const char *open[] = { "loadfile", argv[1], NULL };
    check(mpv_command(player, open), "loadfile");
    wait_for(player, MPV_EVENT_PLAYBACK_RESTART);
    if (integer(player, "width") != 128 || integer(player, "height") != 72
        || integer(player, "audio-params/samplerate") != 48000) return 1;
    char *version = mpv_get_property_string(player, "mpv-version");
    if (!version) return 1;
    printf("%s, 128x72 video, 48000 Hz audio\n", version);
    mpv_free(version);
    const char *seek[] = { "seek", "0.5", "absolute+exact", NULL };
    check(mpv_command(player, seek), "seek");
    wait_for(player, MPV_EVENT_PLAYBACK_RESTART);
    double position = 0;
    check(mpv_get_property(player, "time-pos", MPV_FORMAT_DOUBLE, &position), "seeked position");
    if (position < 0.45 || position > 0.55) return 1;
    check(mpv_set_property_string(player, "pause", "no"), "play");
    wait_for(player, MPV_EVENT_END_FILE);
    mpv_terminate_destroy(player);
    printf("Paused seek at %.3f s, resumed, reached EOF and destroyed the Android core\n", position);
    return 0;
}
