// SPDX-License-Identifier: GPL-3.0-or-later
#include "depth-history.h"

namespace zipdepth {

void DepthHistory::reset() {
    ++generation;
    ready = {};
}

bool DepthHistory::complete(DepthRequest request, const ncnn::VkMat& map) {
    if (request.generation != generation || map.empty()) return false;
    if (ready[0].map.empty() || request.ptsUs > ready[0].ptsUs) {
        ready[1] = ready[0];
        ready[0] = {request.ptsUs, map};
        return true;
    }
    if (request.ptsUs == ready[0].ptsUs || (!ready[1].map.empty() && request.ptsUs <= ready[1].ptsUs)) return false;
    ready[1] = {request.ptsUs, map};
    return true;
}

DepthFrame DepthHistory::at(std::int64_t displayPtsUs, std::int64_t maxAgeUs) const {
    if (maxAgeUs < 0) return {};
    for (const auto& frame : ready) {
        if (frame.map.empty() || frame.ptsUs > displayPtsUs) continue;
        const auto age = static_cast<std::uint64_t>(displayPtsUs) - static_cast<std::uint64_t>(frame.ptsUs);
        if (age <= static_cast<std::uint64_t>(maxAgeUs)) return frame;
    }
    return {};
}

}
