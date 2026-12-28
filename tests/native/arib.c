// SPDX-License-Identifier: GPL-3.0-or-later
#include <assert.h>
#include <math.h>
#include <stdlib.h>
#include <string.h>

#include "arib_bitmap.h"
#include "arib_charset.h"
#include "arib_decoder.h"

static const uint8_t management[] = {
    0, 63, 2, 16, 106, 112, 110, 128, 112, 112, 111, 114, 132, 0, 0, 21, 31, 48, 0, 0, 16, 1, 65, 33, 1, 0, 0, 8, 8, 255, 129, 165, 165, 129, 189, 129, 255
};

struct result {
    int calls;
    double time[128];
    struct b24_page *pages[128];
};

static void display(void *opaque, double pts, struct b24_page *page)
{
    struct result *r = opaque;
    assert(r->calls < 128);
    r->time[r->calls] = pts;
    r->pages[r->calls++] = page;
}

static void clear(struct result *r)
{
    for (int i = 0; i < r->calls; i++)
        mm_b24_page_free(r->pages[i]);
    *r = (struct result){0};
}

static bool statement(struct mm_b24_decoder *d, struct result *r, int service,
                      double time, const uint8_t *input, size_t size)
{
    uint8_t packet[256] = {service * 4, 63, 0, 0, size + 5, 0x1f, 0x20, 0, 0, size};
    assert(size <= sizeof(packet) - 10);
    memcpy(packet + 10, input, size);
    return mm_b24_decode(d, packet, size + 10, time, r->calls ? r->pages[r->calls - 1] : NULL, display, r);
}

static void characters(void)
{
    struct result r = {0};
    struct mm_b24_decoder *d = mm_b24_new(1, false);
    const uint8_t japanese[] = {12, 28, 0x47, 0x48, 0x82, 27, 40, 32, 65, 33,
                                 27, 36, 66, 0x46, 0x7c, 0x4b, 0x5c};
    assert(!statement(d, &r, 1, 0, japanese, sizeof(japanese)));
    assert(mm_b24_decode(d, management, sizeof(management), 0, NULL, display, &r));
    assert(statement(d, &r, 1, 0.1, japanese, sizeof(japanese)));
    struct b24_page *p = r.pages[1];
    assert(r.calls == 2 && !r.pages[0] && p && p->count == 3 && !p->vertical);
    assert(p->width == 960 && p->height == 540);
    struct b24_mark *dr = p->marks;
    assert(dr->x == 320 && dr->y == 420 && dr->fg == 0xff00ff00 && dr->object);
    assert(dr->object->width == 8 && dr->object->depth == 1 && dr->object->data[3] == 165);
    assert(p->marks[1].code == 0x65e5 && p->marks[2].code == 0x672c);
    assert(mm_b24_decode(d, management, sizeof(management), 1, p, display, &r) && r.calls == 2);
    // A group with a valid timed clear followed by a truncated CSI is atomic.
    const uint8_t broken[] = {0x81, 12, 0x9d, 32, 0x41, 0x9b, '1'};
    assert(!statement(d, &r, 1, 1.1, broken, sizeof(broken)) && r.calls == 2);
    const uint8_t added[] = {0x98, 0x43, 0x46, 0x7c};
    assert(statement(d, &r, 1, 1.2, added, sizeof(added)));
    p = r.pages[2];
    assert(p->count == 6 && p->marks[3].x == 440 && p->marks[5].fg == 0xff00ff00);
    mm_b24_decoder_reset(d);
    assert(p->marks[0].object->data[7] == 255);
    assert(!statement(d, &r, 1, 0, japanese, sizeof(japanese)));
    clear(&r);
    mm_b24_free(d);

    d = mm_b24_new(4, false);
    assert(mm_b24_decode(d, management, sizeof(management), 0, NULL, display, &r));
    const uint8_t ucs[] = {12, 0xc2, 0x86, 'O', 'l', 0xc3, 0xa1, 0xc2, 0x9d, 32, 0x54, 12};
    for (size_t n = 1; n < sizeof(ucs); ++n) {
        uint32_t scalar;
        assert(mm_b24_utf8(ucs + n, sizeof(ucs) - n, &scalar) <= sizeof(ucs) - n);
    }
    assert(!statement(d, &r, 1, 0.1, japanese, sizeof(japanese)));
    assert(statement(d, &r, 4, 0.2, ucs, sizeof(ucs)) && r.calls == 3);
    p = r.pages[1];
    assert(p && p->count == 3 && p->marks[0].fg == 0xff00ffff && p->marks[2].code == 0xe1);
    assert(!r.pages[2] && fabs(r.time[2] - 2.2) < 0.00001);
    const uint8_t surrogate[] = {0xed, 0xa0, 0x80};
    assert(!statement(d, &r, 4, 3, surrogate, sizeof(surrogate)));
    clear(&r);
    mm_b24_free(d);
}

static void positions(void)
{
    struct result r = {0};
    struct mm_b24_decoder *d = mm_b24_new(1, false);
    uint8_t setup[] = {0, 63, 1, 16, 'j', 'p', 'n', 0x90, 0, 0, 0};
    assert(mm_b24_decode(d, setup, sizeof(setup), 0, NULL, display, &r));
    const uint8_t vertical[] = {28, 0x41, 0x42, 0x91, 0x47, 0x46, 0x7c, 0x4b, 0x5c, 13, 0x46, 0x7c};
    assert(statement(d, &r, 1, 1, vertical, sizeof(vertical)));
    struct b24_page *p = r.pages[1];
    assert(p && p->vertical && p->anchored && p->flashing);
    assert(p->marks[0].x == 864 && p->marks[0].y == 120 && p->marks[0].flash == -1);
    assert(p->marks[1].x == 864 && p->marks[1].y == 180);
    assert(p->marks[2].x == 816 && p->marks[2].y == 0);
    setup[7] = 0x81;
    assert(mm_b24_decode(d, setup, sizeof(setup), 2, p, display, &r));
    const uint8_t roll[] = {28, 0x48, 0x41, 0x46, 0x7c, 13, 0x4b, 0x5c};
    assert(statement(d, &r, 1, 2.1, roll, sizeof(roll)));
    p = r.pages[3];
    assert(p && p->count == 2 && p->marks[0].y == 420 && p->marks[1].y == 480);
    clear(&r);
    mm_b24_free(d);

    d = mm_b24_new(1, true);
    assert(mm_b24_decode(d, management, sizeof(management), 0, NULL, display, &r));
    const uint8_t mobile[] = {0x21, 0xc6, 0xfc};
    assert(statement(d, &r, 1, 0.1, mobile, sizeof(mobile)));
    p = r.pages[1];
    assert(p && p->width == 320 && p->height == 180 && p->marks[0].object);
    assert(p->marks[1].x == 20 && p->marks[1].code == 0x65e5);
    clear(&r);
    mm_b24_free(d);
}

static void images(void)
{
    uint8_t input[] = {
        1, 184, 1, 196, 0, 137, 80, 78, 71, 13, 10, 26, 10, 0, 0,
        0, 13, 73, 72, 68, 82, 0, 0, 0, 28, 0, 0, 0, 16, 8,
        3, 0, 0, 0, 50, 17, 239, 221, 0, 0, 0, 23, 73, 68, 65,
        84, 120, 156, 99, 96, 68, 2, 28, 28, 28, 28, 200, 124, 134, 81,
        201, 161, 38, 9, 0, 45, 253, 3, 129, 193, 152, 109, 134, 0, 0,
        0, 0, 73, 69, 78, 68, 174, 66, 96, 130,
    };
    struct b24_bitmap image;
    for (size_t size = 0; size < sizeof(input); size++)
        assert(!mm_b24_bitmap(&image, input, size, 448));
    assert(!mm_b24_bitmap(&image, input, sizeof(input), 447));
    assert(mm_b24_bitmap(&image, input, sizeof(input), 448));
    assert(image.x == 440 && image.y == 452 && image.width == 28 && image.height == 16);
    for (int i = 0; i < 448; i++)
        assert(image.pixels[i] == (i % 28 >= 12 && i % 28 < 16 ? 8 : 1));
    free(image.pixels);
    input[sizeof(input) - 13] ^= 1;
    assert(!mm_b24_bitmap(&image, input, sizeof(input), 448));
}

static void receive(void *opaque, double pts, const struct mm_b24_group *group,
                    const uint8_t *data, size_t size)
{
    int *received = opaque;
    assert(pts == 1 && size == 11 && group->bytes == 6);
    assert(group->service == 1 || group->service == 4);
    assert(data[10] == 12);
    *received = *received * 10 + group->service;
}

static void link(struct mm_b24_receiver *r, int service, int number, bool damage)
{
    const uint8_t body[] = {63, 0, 0, 6, 31, 32, 0, 0, 1, 12};
    uint8_t packet[15] = {128, 255, 240, service * 4, number, 1, 0, 5};
    memcpy(packet + 8, body + number * 5, 5);
    unsigned crc = 0;
    for (int i = 3; i < 13; i++) {
        crc ^= packet[i] << 8;
        for (int j = 0; j < 8; j++)
            crc = (crc << 1 ^ (crc & 32768 ? 0x1021 : 0)) & 65535;
    }
    packet[13] = crc >> 8;
    packet[14] = crc ^ damage;
    mm_b24_push(r, 1 + number, packet, sizeof(packet));
}

int main(void)
{
    int received = 0;
    struct mm_b24_receiver *receiver = mm_b24_open(&received, receive);
    link(receiver, 1, 0, false);
    link(receiver, 4, 0, false);
    link(receiver, 4, 1, false);
    link(receiver, 1, 1, false);
    assert(received == 41);
    link(receiver, 1, 0, false);
    link(receiver, 1, 1, true);
    link(receiver, 1, 1, false);
    link(receiver, 4, 0, false);
    mm_b24_reset(receiver);
    link(receiver, 4, 1, false);
    assert(received == 41);
    mm_b24_close(receiver);
    characters();
    positions();
    images();
    return 0;
}
