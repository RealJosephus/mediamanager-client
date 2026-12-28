// SPDX-License-Identifier: GPL-3.0-or-later
#include "cc_sample.h"

#include <stdlib.h>
#include <string.h>

enum { REORDER = 32 };

struct sample {
    double pts;
    size_t size;
    uint8_t bytes[];
};

struct mm_cc_receiver {
    void *opaque;
    mm_cc_output output;
    bool known[MM_CC_COUNT];
    uint8_t scratch[MM_CC_BYTES];
    struct sample *pending[REORDER + 1];
    size_t queued;

    // Channel, text mode and XDS are properties of a field. Do not copy
    // either field's active channel into the other when guessing a track.
    uint8_t channel[2];
    bool text[2], xds;
    int previous, sequence;
    double start;
    size_t remaining, count;
    uint8_t packet[127];
};

struct mm_cc_receiver *mm_cc_open(void *opaque, mm_cc_output output)
{
    if (!output)
        return NULL;
    struct mm_cc_receiver *cc = calloc(1, sizeof(*cc));
    if (cc) {
        cc->opaque = opaque;
        cc->output = output;
        mm_cc_reset(cc);
    }
    return cc;
}

void mm_cc_declare(struct mm_cc_receiver *cc, int service)
{
    if (!cc || service < 1 || service >= MM_CC_COUNT || cc->known[service])
        return;
    cc->known[service] = true;
    cc->output(cc->opaque, service, 0, NULL, 0);
}

static void lost(struct mm_cc_receiver *cc, double pts)
{
    static const uint8_t reset = 0x8f;
    cc->remaining = 0;
    cc->previous = -1;
    for (int i = MM_CC_DIGITAL + 1; i < MM_CC_COUNT; i++)
        if (cc->known[i])
            cc->output(cc->opaque, i, pts, &reset, 1);
}

static bool blocks(struct mm_cc_receiver *cc, bool send)
{
    for (size_t i = 0; i < cc->count;) {
        uint8_t header = cc->packet[i++];
        if (!header)
            continue;
        int number = header >> 5;
        size_t length = header & 31;
        if (!number || !length)
            return false;
        if (number == 7) {
            if (i == cc->count)
                return false;
            number = cc->packet[i++] & 63;
            if (number < 7)
                return false;
        }
        if (length > cc->count - i)
            return false;
        if (send) {
            int service = MM_CC_DIGITAL + number;
            mm_cc_declare(cc, service);
            cc->output(cc->opaque, service, cc->start, cc->packet + i, length);
        }
        i += length;
    }
    return true;
}

static void digital(struct mm_cc_receiver *cc, double pts, bool start, uint8_t a, uint8_t b)
{
    if (start) {
        int sequence = a >> 6;
        if (cc->remaining || (cc->previous >= 0 && ((cc->previous + 1) & 3) != sequence))
            lost(cc, pts);
        cc->sequence = sequence;
        cc->start = pts;
        cc->remaining = ((a & 63) ? (a & 63) : 64) - 1;
        cc->packet[0] = b;
        cc->count = 1;
    } else if (cc->remaining) {
        cc->packet[cc->count++] = a;
        cc->packet[cc->count++] = b;
        cc->remaining--;
    } else {
        return;
    }
    if (!cc->remaining) {
        // Validate the entire packet before releasing any service. A bad
        // extended service number near the end invalidates earlier blocks.
        if (blocks(cc, false)) {
            cc->previous = cc->sequence;
            blocks(cc, true);
        } else {
            lost(cc, cc->start);
        }
    }
}

static bool odd(uint8_t v)
{
    v ^= v >> 4;
    v ^= v >> 2;
    return (v ^ (v >> 1)) & 1;
}

static void analog(struct mm_cc_receiver *cc, unsigned field, uint8_t a, uint8_t b)
{
    if (!odd(a) || !odd(b))
        return;
    a &= 127;
    b &= 127;
    if (a < 16) {
        if (field && a)
            cc->xds = a != 15;
        return;
    }
    if (a < 32) {
        if (b < 32)
            return;
        if (field)
            cc->xds = false;
        if ((a & 6) == 4 && b < 48) {
            switch (b) {
            case 0x2a: case 0x2b:
                cc->text[field] = true;
                break;
            case 0x20: case 0x25: case 0x26: case 0x27: case 0x29: case 0x2f:
                cc->text[field] = false;
                break;
            }
        }
        cc->channel[field] = 1 + field * 2 + ((a >> 3) & 1);
    }
    if (!cc->text[field] && !(field && cc->xds))
        mm_cc_declare(cc, cc->channel[field]);
}

static void receive(struct mm_cc_receiver *cc, struct sample *sample)
{
    uint8_t *p = sample->bytes;
    double pts = sample->pts;
    size_t fields[2] = {0};
    for (size_t i = 0; i < sample->size; i += 3) {
        unsigned type = p[i] & 3;
        if (!(p[i] & 4)) {
            if (type >= 2 && cc->remaining)
                lost(cc, pts);
            continue;
        }
        if (type < 2) {
            analog(cc, type, p[i + 1], p[i + 2]);
            fields[type] += 2;
        } else {
            digital(cc, pts, type == 3, p[i + 1], p[i + 2]);
        }
    }

    // Route the whole field, including parity errors and XDS. The libzvbi
    // channel decoder needs those transitions, even for an unselected peer.
    for (int field = 0; field < 2; field++) {
        if (!fields[field])
            continue;
        size_t n = 0;
        for (size_t i = 0; i < sample->size; i += 3) {
            if ((p[i] & 7) != 4 + field)
                continue;
            cc->scratch[n++] = p[i + 1];
            cc->scratch[n++] = p[i + 2];
        }
        for (int s = 1 + field * 2; s <= 2 + field * 2; s++)
            if (cc->known[s])
                cc->output(cc->opaque, s, pts, cc->scratch, n);
    }
    free(sample);
}

static void pop(struct mm_cc_receiver *cc)
{
    struct sample *item = cc->pending[0];
    cc->queued--;
    memmove(cc->pending, cc->pending + 1, cc->queued * sizeof(*cc->pending));
    receive(cc, item);
}

void mm_cc_push(struct mm_cc_receiver *cc, enum mm_cc_format format, int width,
                double pts, double dts, const uint8_t *data, size_t size)
{
    if (!cc)
        return;
    size_t n = mm_cc_extract(format, width, data, size, cc->scratch);
    if (n) {
        struct sample *item = malloc(sizeof(*item) + n);
        if (!item)
            return;
        item->pts = pts;
        item->size = n;
        memcpy(item->bytes, cc->scratch, n);
        size_t i = cc->queued++;
        while (i && cc->pending[i - 1]->pts > pts) {
            cc->pending[i] = cc->pending[i - 1];
            i--;
        }
        cc->pending[i] = item;
    }
    // Video packets arrive in decode order. A reference picture may
    // complete a packet whose start is still in an undispatched B-frame.
    while (cc->queued && (cc->pending[0]->pts <= dts || cc->queued > REORDER))
        pop(cc);
}

void mm_cc_flush(struct mm_cc_receiver *cc)
{
    while (cc && cc->queued)
        pop(cc);
}

void mm_cc_reset(struct mm_cc_receiver *cc)
{
    if (!cc)
        return;
    while (cc->queued)
        free(cc->pending[--cc->queued]);
    cc->channel[0] = 1;
    cc->channel[1] = 3;
    cc->text[0] = cc->text[1] = cc->xds = false;
    cc->previous = -1;
    cc->remaining = 0;
}

void mm_cc_close(struct mm_cc_receiver *cc)
{
    mm_cc_reset(cc);
    free(cc);
}
