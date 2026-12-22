// SPDX-License-Identifier: GPL-3.0-or-later
#pragma once

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

struct sh_stream;
struct demuxer;
struct demux_packet;

// Once the demuxer has accepted the Cues table its entries are immutable.
typedef struct mkv_index {
    int tnum;
    int64_t timecode, duration;
    uint64_t filepos; // position of the cluster which contains the packet
    uint64_t relative;
} mkv_index_t;

struct timeline_cache {
    bool disabled;
    const char *etag, *modified;
    const mkv_index_t *index;
    size_t count;
    int64_t scale_ns;
    struct {
        struct demux_packet *packet;
        int stream;
        size_t bytes;
    } recent[64];
    int used;
    size_t bytes;
};

struct timeline_sample {
    struct demux_packet *packet;
    const char *etag, *modified;
    bool buffered;
    int64_t offset, size, ticks;
    uint64_t relative;
    int track;
};

void timeline_publish_cues(struct demuxer *d, const mkv_index_t *index,
                           size_t count, int64_t scale_ns);
struct timeline_sample timeline_snapshot(struct sh_stream *stream, double time);

void cmd_timeline_preview(void *context);
