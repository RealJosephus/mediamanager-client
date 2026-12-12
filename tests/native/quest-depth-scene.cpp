#include "movie-scene.h"
#include <cassert>

int main() {
    using namespace spatial_depth;
    constexpr int period = 16667;
    MovieScene scene;
    SceneSummary dark{}, bright{};
    dark[0] = bright[15 * 4] = 144;
    bright[16 * 4] = 220;
    DepthSamples range{};
    for (size_t i = 0; i < range.size(); i += 4) {
        range[i + 1] = 0x3c; // binary16 1.0, 3.0
        range[i + 3] = 0x42;
    }
    assert(!scene.observe(0, period, dark));
    assert(scene.normalize(range) && scene.low == 1 && scene.high == 3);
    assert(scene.maps.complete(scene.maps.request(0), 1));
    const auto pending = scene.maps.request(period);
    assert(!scene.observe(period, period, dark));
    assert(scene.maps.complete(scene.maps.request(2 * period), 2));
    assert(scene.maps.at(period, period).map == 1 && scene.maps.after(period, period).map == 2);
    assert(!scene.maps.at(4 * period + 1, 2 * period).map);
    assert(scene.observe(2 * period, period, bright));
    assert(scene.cuts == 1 && scene.discontinuities == 0);
    bright[16 * 4] = 0; // Subsequent frames have the same colors.
    assert(scene.low == 0 && scene.high == 0);
    assert(!scene.maps.at(2 * period, period).map && !scene.maps.after(period, period).map);
    assert(!scene.maps.complete(pending, 9));
    range.fill(0);
    assert(scene.normalize(range) && scene.low == 0 && scene.high == 0);
    const auto shot = scene.maps.request(2 * period);
    assert(scene.maps.complete(shot, 3));
    assert(scene.observe(0, period, bright)); // Seek to a visually identical shot.
    assert(!scene.maps.current(shot) && !scene.maps.at(0, period).map);
    assert(scene.observe(1000000, period, bright)); // Forward discontinuity.
    assert(!scene.observe(1000000 + period, period, bright));
    assert(scene.cuts == 1 && scene.discontinuities == 2);
    range.fill(0xff); // No finite positive samples.
    assert(!scene.normalize(range));
}
