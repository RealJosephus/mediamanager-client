// SPDX-License-Identifier: GPL-3.0-or-later
#include <assert.h>
#include <string.h>
#include "timeline-block.h"

#define SPAN(x) ((struct preview_span){x, sizeof(x)})
#define CLUSTER 0x1f, 0x43, 0xb6, 0x75, 0xff
#define TIMESTAMP 0xe7, 0x81, 50
#define PICTURE 0x81, 0xff, 0xfd, 0x80, 'a', 'b', 'c'
#define BLOCK 0xa1, 0x87, PICTURE

static void expect_frame(struct preview_span frame)
{
    assert(frame.size == 3 && memcmp(frame.data, "abc", 3) == 0);
}

int main(void)
{
    const uint8_t frames[] = {CLUSTER, TIMESTAMP,
        0xa3, 0x85, 0x82, 0xff, 0xfd, 0x80, 'x',
        0xa3, 0x85, 0x81, 0, 1, 0x80, 'y',
        0xa3, 0x87, PICTURE,
        0xa3, 0x87, 0x81}; // The following packet is outside the window.
    expect_frame(preview_block(SPAN(frames), 1, 47, UINT64_MAX));
    expect_frame(preview_block(SPAN(frames), 1, 47, 17));
    assert(!preview_block(SPAN(frames), 1, 47, 10).size);
    assert(!preview_block(SPAN(frames), 1, 47, 18).size);
    assert(!preview_block(SPAN(frames), 1, 50, UINT64_MAX).size);
    assert(!preview_block(SPAN(frames), 3, 47, UINT64_MAX).size);
    assert(preview_block(SPAN(frames), 1, 51, 10).data[0] == 'y');
    const uint8_t group[] = {CLUSTER, 0xa0, 0x89, BLOCK, TIMESTAMP};
    expect_frame(preview_block(SPAN(group), 1, 47, 0));
    expect_frame(preview_block(SPAN(group), 1, 47, 2));
    const uint8_t dependent[] = {CLUSTER, TIMESTAMP, 0xa0, 0x8c, BLOCK, 0xfb, 0x81, 0};
    const uint8_t double_block[] = {CLUSTER, TIMESTAMP, 0xa0, 0x92, BLOCK, BLOCK};
    const uint8_t spliced[] = {CLUSTER, TIMESTAMP, CLUSTER, TIMESTAMP, 0xa3, 0x87, PICTURE};
    const uint8_t reserved[] = {CLUSTER, TIMESTAMP, 0xa3, 0x87, 0xff, 0xff, 0xfd, 0x80, 'a', 'b', 'c'};
    assert(!preview_block(SPAN(dependent), 1, 47, UINT64_MAX).size);
    assert(!preview_block(SPAN(double_block), 1, 47, UINT64_MAX).size);
    assert(!preview_block(SPAN(spliced), 1, 47, UINT64_MAX).size);
    expect_frame(preview_block(SPAN(reserved), 127, 47, 3));
    for (size_t n = 0; n < sizeof(group); ++n) {
        struct preview_span partial = {group, n};
        assert(!preview_block(partial, 1, 47, UINT64_MAX).size);
    }

    const uint8_t fixed[] = {1, 'a', 'b', 'c', 4, 5, 6};
    const uint8_t xiph[] = {1, 3, 'a', 'b', 'c', 4};
    const uint8_t ebml[] = {2, 0x83, 0xbe, 'a', 'b', 'c', 4, 5, 6};
    expect_frame(preview_first_frame(SPAN(fixed), 2));
    expect_frame(preview_first_frame(SPAN(xiph), 1));
    expect_frame(preview_first_frame(SPAN(ebml), 3));
    const uint8_t bad[] = {2, 0x83, 0x81, 'a', 'b', 'c', 4, 5};
    for (int lacing = 1; lacing <= 3; ++lacing)
        assert(!preview_first_frame(SPAN(bad), lacing).size);
    return 0;
}
