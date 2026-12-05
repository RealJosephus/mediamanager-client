// SPDX-License-Identifier: GPL-3.0-or-later
#pragma once

#include <mat.h>
#include <array>
#include <cstdint>

namespace zipdepth {

struct DepthRequest {
    std::uint64_t generation;
    std::int64_t ptsUs;
};

struct DepthFrame {
    std::int64_t ptsUs{};
    ncnn::VkMat map;
};

// Owned by the playback thread. Return GPU work here after its completion fence signals.
class DepthHistory {
public:
    DepthRequest request(std::int64_t ptsUs) const { return {generation, ptsUs}; }
    void reset();
    bool complete(DepthRequest request, const ncnn::VkMat& map);
    // Holding the returned buffer keeps it alive until presentation completes.
    DepthFrame at(std::int64_t displayPtsUs, std::int64_t maxAgeUs) const;

private:
    std::uint64_t generation{};
    std::array<DepthFrame, 2> ready{};
};

}
