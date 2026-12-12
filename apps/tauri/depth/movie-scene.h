// SPDX-License-Identifier: GPL-3.0-or-later
#pragma once

#include "frame-history.h"
#include <algorithm>
#include <cmath>
#include <cstdlib>

namespace spatial_depth {

using SceneSummary = std::array<unsigned char, 17 * 4>;
using DepthSamples = std::array<unsigned char, 16 * 9 * 4>;

class MovieScene {
public:
    FrameHistory<unsigned> maps;
    float low{}, high{};
    std::uint64_t cuts{}, discontinuities{};

    bool observe(std::int64_t pts, std::int64_t period, const SceneSummary& summary) {
        int histogramChange = 0;
        for (size_t i = 0; i < 16; ++i) histogramChange += std::abs(int(summary[i * 4]) - previous[i * 4]);
        constexpr int count = 16 * 9;
        const float meanDifference = summary[16 * 4];
        const bool jump = lastPts && (pts <= *lastPts ||
            std::uint64_t(pts) - std::uint64_t(*lastPts) > std::uint64_t(std::max<std::int64_t>(4 * period, 250000)));
        const bool reset = lastPts && (jump || meanDifference > 70 || (meanDifference > 22 && histogramChange > count) ||
            (meanDifference > 32 && meanDifference > 3 * motion + 12));
        if (reset) {
            // Seeking also invalidates the history, but does not exercise continuous shot detection.
            if (jump) ++discontinuities;
            else ++cuts;
            maps.reset();
            low = high = 0;
        }
        motion = reset || !lastPts ? 0.0f : 0.5f * (motion + meanDifference);
        lastPts = pts;
        previous = summary;
        return reset;
    }

    // Sampled positive fp16 inverse depths, transported losslessly in RGBA8 pairs.
    bool normalize(const DepthSamples& samples) {
        std::array<float, 16 * 9 * 2> values;
        size_t used = 0;
        for (size_t i = 0; i < samples.size(); i += 2) {
            const unsigned h = samples[i] | (unsigned(samples[i + 1]) << 8);
            const int exponent = (h >> 10) & 31;
            if ((h & 0x8000) || exponent == 31) continue;
            int significand = (h & 1023) + (exponent ? 1024 : 0);
            values[used++] = std::ldexp(float(significand), (exponent ? exponent : 1) - 25);
        }
        if (!used) return false;
        std::sort(values.begin(), values.begin() + used);
        const float minimum = values[used / 50], maximum = values[used - 1 - used / 50];
        const float blend = high > low ? 0.25f : 1.0f;
        low += blend * (minimum - low);
        high += blend * (maximum - high);
        return true;
    }
private:
    std::optional<std::int64_t> lastPts;
    SceneSummary previous{};
    float motion{};
};
}
