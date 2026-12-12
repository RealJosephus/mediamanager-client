// SPDX-License-Identifier: GPL-3.0-or-later
// Included by libavformat/mpegts.c before the elementary-stream parser.
#pragma once
#include "avformat.h"
#include <string.h>

// A Blu-ray interleaved file can carry a whole extent of the dependent
// stream before its base extent. Keep decode order from the base PID and
// match only within one continuous timeline. The last PES of either queue
// can still be followed by a continuation with no timestamp.
#define MM_MVC_EXTENT 256
#define MM_MVC_BYTES (64 * 1024 * 1024)
#define MM_MVC_LOOKAHEAD 16
#define MM_MVC_BASE 0x1011
#define MM_MVC_DEPENDENT 0x1012

typedef struct MMViewQueue {
    AVPacket *units[MM_MVC_EXTENT];
    int count;
} MMViewQueue;

typedef struct MMViewPairing {
    MMViewQueue base, dependent;
    int enabled, bytes;
} MMViewPairing;

static AVPacket *mm_mvc_remove(MMViewPairing *state, MMViewQueue *q, int index)
{
    AVPacket *unit = q->units[index];
    state->bytes -= unit->size;
    q->count--;
    memmove(q->units + index, q->units + index + 1, (q->count - index) * sizeof(*q->units));
    return unit;
}

static void mm_mvc_reset(MMViewPairing *state)
{
    while (state->base.count)
        av_packet_free(&state->base.units[--state->base.count]);
    while (state->dependent.count)
        av_packet_free(&state->dependent.units[--state->dependent.count]);
    state->bytes = 0;
}

static int mm_mvc_append(AVPacket *head, const AVPacket *tail)
{
    int ret = av_grow_packet(head, tail->size);
    if (ret < 0)
        return ret;
    memcpy(head->data + head->size - tail->size, tail->data, tail->size);
    head->flags |= tail->flags & AV_PKT_FLAG_CORRUPT;
    return 0;
}

static int mm_mvc_picture_offset(const AVPacket *unit, int dependent)
{
    const uint8_t *data = unit->data;
    for (int i = 0; i + 3 < unit->size; i++) {
        if (data[i] == 0 && data[i + 1] == 0 && data[i + 2] == 1) {
            int kind = data[i + 3] & 31;
            if (dependent ? kind == 20 : (kind == 1 || kind == 5 || kind == 14))
                return i && !data[i - 1] ? i - 1 : i;
        }
    }
    return -1;
}

static int mm_mvc_combine(AVPacket *base, const AVPacket *dep)
{
    // The AVC parser treats a PPS, SEI or AUD after the base slices as
    // the next access unit. Keep both sets of headers before either picture.
    int start = mm_mvc_picture_offset(base, 0);
    int headers = mm_mvc_picture_offset(dep, 1);
    int size = base->size, ret;
    if (start < 0 || headers < 0)
        return AVERROR_INVALIDDATA;
    ret = av_grow_packet(base, dep->size);
    if (ret < 0)
        return ret;
    memmove(base->data + start + headers, base->data + start, size - start);
    memcpy(base->data + start, dep->data, headers);
    memcpy(base->data + size + headers, dep->data + headers, dep->size - headers);
    base->flags |= dep->flags & AV_PKT_FLAG_CORRUPT;
    // The demuxer's seek index must point to the earlier extent.
    if (dep->pos >= 0 && (base->pos < 0 || dep->pos < base->pos))
        base->pos = dep->pos;
    return 0;
}

static int mm_mvc_queue(MMViewPairing *state, MMViewQueue *q, AVPacket *part)
{
    AVPacket *last = q->count ? q->units[q->count - 1] : NULL;
    int ret = 0;
    if (part->size < 0 || part->size > MM_MVC_BYTES - state->bytes)
        return AVERROR_INVALIDDATA;
    if (part->pts == AV_NOPTS_VALUE || (last && last->pts == part->pts)) {
        // After a seek there may be a tail of a packet whose start was discarded.
        if (last) {
            ret = mm_mvc_append(last, part);
            if (ret < 0)
                return ret;
            state->bytes += part->size;
        }
        av_packet_unref(part);
        return 0;
    }
    if (q->count >= MM_MVC_EXTENT)
        return AVERROR_INVALIDDATA;
    last = av_packet_alloc();
    if (!last)
        return AVERROR(ENOMEM);
    state->bytes += part->size;
    av_packet_move_ref(last, part);
    q->units[q->count++] = last;
    return 0;
}

static int mm_mvc_pop(MMViewPairing *state, AVPacket *out, int eof)
{
    MMViewQueue *base = &state->base, *dep = &state->dependent;
    AVPacket *first;
    int index, ret = 0;
    if (base->count <= !eof)
        return AVERROR(EAGAIN);
    for (index = 0; index < dep->count - !eof; index++) {
        if (dep->units[index]->pts == base->units[0]->pts)
            break;
    }
    if (!eof && index >= dep->count - 1) {
        // A later pair can be complete while this view is either in flight
        // or still waiting for its untimed PES tail. Never split that tail.
        if (dep->count && dep->units[dep->count - 1]->pts == base->units[0]->pts)
            return AVERROR(EAGAIN);

        // A seek can land after the missing extent. Allow reordered views
        // to catch up before releasing an unmatched picture to the AVC path.
        if (base->count < MM_MVC_EXTENT) {
            int ready = 0;
            if (base->count < MM_MVC_LOOKAHEAD + 2 || dep->count < MM_MVC_LOOKAHEAD + 1)
                return AVERROR(EAGAIN);
            for (int i = 1; i < base->count - 1 && ready < MM_MVC_LOOKAHEAD; i++)
                for (int j = 0; j < dep->count - 1; j++)
                    if (base->units[i]->pts == dep->units[j]->pts) {
                        ready++;
                        break;
                    }
            if (ready < MM_MVC_LOOKAHEAD)
                return AVERROR(EAGAIN);
        }
    }
    first = mm_mvc_remove(state, base, 0);
    if (index < dep->count - !eof) {
        AVPacket *other = mm_mvc_remove(state, dep, index);
        ret = mm_mvc_combine(first, other);
        av_packet_free(&other);
    }
    if (ret >= 0)
        av_packet_move_ref(out, first);
    av_packet_free(&first);
    return ret;
}
