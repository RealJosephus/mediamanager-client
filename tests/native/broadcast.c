// SPDX-License-Identifier: GPL-3.0-or-later
#include <assert.h>
#include <math.h>
#include <stdio.h>
#include <string.h>

#include "cc_sample.h"
#include "cc_708.h"

#define COUNT(a) (sizeof(a) / sizeof((a)[0]))
static uint8_t output[MM_CC_BYTES];

static void samples(void)
{
    const uint8_t registered[] = {
        0xb5, 0, 0x31, 'G','A','9','4', 3, 0x41, 0xff, 0xfc, 0x94, 0x20, 0xff,
    };
    for (int format = MM_CC_H264; format <= MM_CC_AV1; format++) {
        uint8_t sample[64] = {0, 0, 0, 1};
        size_t n = 4;
        if (format == MM_CC_MPEG2) {
            sample[n++] = 0xb2;
            memcpy(sample + n, registered + 3, sizeof(registered) - 3);
            n += sizeof(registered) - 3;
        } else {
            if (format == MM_CC_AV1) {
                n = 0;
                sample[n++] = 0x2a;
                sample[n++] = 1 + sizeof(registered);
                sample[n++] = 4;
            } else {
                if (format == MM_CC_H264) {
                    sample[n++] = 6;
                } else {
                    sample[n++] = format == MM_CC_HEVC ? 78 : 0;
                    sample[n++] = format == MM_CC_HEVC ? 1 : (23 << 3) | 1;
                }
                sample[n++] = 4;
                sample[n++] = sizeof(registered);
            }
            memcpy(sample + n, registered, sizeof(registered));
            n += sizeof(registered);
        }
        assert(mm_cc_extract(format, 0, sample, n, output) == 3);
        assert(!memcmp(output, registered + 10, 3));
        for (size_t prefix = 0; prefix < n; prefix++)
            assert(!mm_cc_extract(format, 0, sample, prefix, output));
        if (format < MM_CC_MPEG2) {
            sample[3] = n - 4;
            assert(mm_cc_extract(format, 4, sample, n, output) == 3);
            sample[3]++;
            assert(!mm_cc_extract(format, 4, sample, n, output));
        }
    }
    uint8_t qt[] = {
        0,0,0,10,'c','d','a','t', 0x94,0x20,
        0,0,0,10,'c','d','t','2', 0x1c,0x20,
        0,0,0,24,'c','c','d','p', 0x96,0x69,16,0x4f,0x40,0,3,0x72,0xe1,0xff,2,0x21,0x74,0,3,0,
    };
    for (size_t i = 28; i + 1 < sizeof(qt); i++)
        qt[sizeof(qt) - 1] -= qt[i];
    assert(mm_cc_extract(MM_CC_QUICKTIME, 0, qt, sizeof(qt), output) == 9);
    assert(output[0] == 0xfc && output[3] == 0xfd && output[6] == 0xff);
    qt[sizeof(qt) - 1]++;
    assert(mm_cc_extract(MM_CC_QUICKTIME, 0, qt, sizeof(qt), output) == 6);
}

struct record {
    bool known[MM_CC_COUNT];
    int service[32], count;
    double time[32];
    uint8_t command[32];
};

static void receive(void *opaque, int service, double time, const uint8_t *p, size_t n)
{
    struct record *r = opaque;
    assert(service > 0 && service < MM_CC_COUNT);
    if (!n) {
        assert(!r->known[service]);
        r->known[service] = true;
        return;
    }
    assert(r->known[service] && r->count < 32);
    r->service[r->count] = service;
    r->time[r->count] = time;
    r->command[r->count++] = p[0];
}

static void transport(void)
{
    struct record r = {0};
    struct mm_cc_receiver *cc = mm_cc_open(&r, receive);
    assert(cc);
    const uint8_t start[] = {0xff, 2, 0xe1};
    const uint8_t stop[] = {0xfe, 0xc9, 'a'};
    mm_cc_push(cc, MM_CC_TRIPLES, 0, 4, 1, stop, sizeof(stop));
    mm_cc_push(cc, MM_CC_TRIPLES, 0, 2, 2, start, sizeof(start));
    assert(!r.count);
    mm_cc_push(cc, MM_CC_TRIPLES, 0, 6, 4, NULL, 0);
    assert(r.count == 1 && r.service[0] == 13 && r.time[0] == 2 && r.command[0] == 'a');
    const uint8_t missing[] = {0xff, 0x82, 0x21, 0xfe, 'b', 0};
    mm_cc_push(cc, MM_CC_TRIPLES, 0, 7, 7, missing, sizeof(missing));
    assert(r.count == 3 && r.service[1] == 13 && r.command[1] == 0x8f);
    assert(r.service[2] == 5 && r.command[2] == 'b');
    const uint8_t invalid[] = {0xff, 0xc3, 0x41, 0xfe, 'c', 0xe1, 0xfe, 0xc6, 'z'};
    mm_cc_push(cc, MM_CC_TRIPLES, 0, 8, 8, invalid, sizeof(invalid));
    assert(!r.known[6] && r.count == 5);
    assert(r.command[3] == 0x8f && r.command[4] == 0x8f);
    mm_cc_reset(cc);
    const uint8_t xds[] = {0xfd, 1, 1, 0xfd, 0xc1, 0xc2, 0xfc, 0x14, 0x20};
    mm_cc_push(cc, MM_CC_TRIPLES, 0, 9, 9, xds, sizeof(xds));
    assert(!r.known[1] && !r.known[3]);
    const uint8_t analog[] = {0xfc, 0x94, 0x20, 0xfd, 0x1c, 0x20};
    mm_cc_push(cc, MM_CC_TRIPLES, 0, 10, 9, analog, sizeof(analog));
    mm_cc_reset(cc);
    mm_cc_flush(cc);
    assert(!r.known[1] && !r.known[4]);
    mm_cc_push(cc, MM_CC_TRIPLES, 0, 10, 9, analog, sizeof(analog));
    mm_cc_flush(cc);
    assert(r.known[1] && !r.known[2] && !r.known[3] && r.known[4]);
    mm_cc_close(cc);
}

struct times { double last; int count; };
static void update(void *opaque, double time, const struct cc_screen *s)
{
    struct times *t = opaque;
    assert(time >= t->last);
    t->last = time;
    t->count++;
    for (int i = 0; i < CC_WINDOWS; i++) {
        const struct cc_window *w = &s->windows[i];
        if (!w->defined)
            continue;
        assert(w->line >= 0 && w->line < mm_708_lines(w));
        assert(w->offset >= 0 && w->offset <= mm_708_length(w));
    }
}

static void windows(void)
{
    struct times t = {0};
    struct mm_708 cc = { .wide = true };
    mm_708_reset(&cc);
    struct cc_window *w = &cc.screen.windows[0];
    const uint8_t first[] = {
        0x98, 56, 227, 50, 0x71, 3, 33,
        0x91, 15, 192, 0, 'T','V',' ','A','B',0x10,
    };
    mm_708_input(&cc, 1, first, sizeof(first), update, &t);
    assert(w->rows == 2 && w->columns == 4 && w->cells[0].code == 'T');
    assert(w->cells[CC_COLS].code == 'A' && w->cells[CC_COLS + 1].code == 'B');
    const uint8_t second[] = {0x25, 0x8d, 25, 0x91, 0x8f, 0x8e, 0x01, 0x8a, 1};
    mm_708_input(&cc, 2, second, sizeof(second), update, &t);
    assert(w->cells[CC_COLS + 2].code == 0x2026 && w->visible && cc.delayed);
    assert(t.count == 2 && t.last == 2);
    struct mm_708 projected = cc;
    struct times future = t;
    mm_708_tick(&projected, 5, update, &future);
    assert(!projected.screen.windows[0].visible && future.last == 4.5 && w->visible);
    const uint8_t cancel[] = {0x8e};
    mm_708_input(&cc, 3, cancel, sizeof(cancel), update, &t);
    assert(!w->visible && !cc.delayed && t.last == 3 && w->pen.fg == 0x8f);
    const uint8_t wipe[] = {
        0x98, 24, 227, 50, 0x71, 5, 0, 0x97, 0, 0, 12, 0x22, 0x89, 1,
    };
    mm_708_input(&cc, 4, wipe, sizeof(wipe), update, &t);
    assert(w->cells[CC_COLS].code == 'A' && w->columns == 6 && w->pen.bg == 0x8e);
    assert(mm_708_fraction(w, 4.5) == 0.5);
    const uint8_t hide[] = {0x8a, 1};
    mm_708_input(&cc, 4.5, hide, sizeof(hide), update, &t);
    assert(mm_708_fraction(w, 4.75) == 0.25 && !mm_708_active(w, 5));
    const uint8_t vertical[] = {0x97, 0, 0, 0x64, 0, 0x0c, 0x89, 1, 'a','b','c'};
    mm_708_input(&cc, 6, vertical, sizeof(vertical), update, &t);
    assert(w->cells[0].code == 'a' && w->cells[CC_COLS].code == 'b' && w->cells[1].code == 'c');
    const uint8_t ext[] = {0x10, 0x90, 63};
    mm_708_input(&cc, 7, ext, sizeof(ext), update, &t);
    const uint8_t values[63] = {0x8f, 0x8e};
    mm_708_input(&cc, 8, values, sizeof(values), update, &t);
    assert(!cc.count && w->defined);
    const uint8_t reset[] = {0x8f};
    mm_708_input(&cc, 9, reset, sizeof(reset), update, &t);
    assert(!w->defined && cc.screen.current < 0 && t.last == 9);
}

int main(void)
{
    samples();
    transport();
    windows();
    puts("Verified caption access units, reordered services, pen directions and media-time effects.");
}
