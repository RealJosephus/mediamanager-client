// SPDX-License-Identifier: GPL-3.0-or-later
#include "mvc_probe.h"
#include <assert.h>

int main(void)
{
    const uint8_t config[] = {1, 66, 0, 41, 0xff};
    uint8_t sample[] = {0, 0, 0, 2, 0x65, 0x80, 0, 0, 0, 5, 0x74, 0, 0, 0x45, 0x80};
    const uint8_t annex_b[] = {0, 0, 0, 1, 0x65, 0x80, 0, 0, 1, 0x74, 0, 0, 0x45, 0x80};
    assert(mm_mvc_packet(NULL, 0, annex_b, sizeof(annex_b)));
    assert(mm_mvc_packet(config, sizeof(config), sample, sizeof(sample)));
    for (size_t size = 0; size < sizeof(sample); ++size)
        assert(!mm_mvc_packet(config, sizeof(config), sample, size));
    sample[11] = 0x80; // SVC
    assert(!mm_mvc_packet(config, sizeof(config), sample, sizeof(sample)));
    sample[11] = 0;
    sample[13] = 5; // No dependent view.
    assert(!mm_mvc_packet(config, sizeof(config), sample, sizeof(sample)));
    sample[13] = 0x45;
    sample[6] = 0xff; // Truncated length-prefixed unit.
    assert(!mm_mvc_packet(config, sizeof(config), sample, sizeof(sample)));
    return 0;
}
