// SPDX-License-Identifier: GPL-3.0-or-later
#pragma once

#include <array>
#include <cstdint>
#include <optional>

namespace spatial_depth {

struct DepthRequest {
    std::uint64_t generation;
    std::int64_t ptsUs;
};

// The owner publishes completed GPU buffers or textures here. Reset invalidates outstanding requests.
template<class Map> class FrameHistory {
public:
    struct Frame {
        std::int64_t ptsUs{};
        Map map{};
    };

    DepthRequest request(std::int64_t ptsUs) const { return {generation, ptsUs}; }
    bool current(DepthRequest request) const { return request.generation == generation; }
    void reset() { ++generation; ready = {}; }

    bool complete(DepthRequest request, const Map& map) {
        if (!current(request)) return false;
        if (!ready[0] || request.ptsUs > ready[0]->ptsUs) {
            ready[1] = ready[0];
            ready[0] = Frame{request.ptsUs, map};
            return true;
        }
        if (request.ptsUs == ready[0]->ptsUs || (ready[1] && request.ptsUs <= ready[1]->ptsUs)) return false;
        ready[1] = Frame{request.ptsUs, map};
        return true;
    }

    Frame at(std::int64_t pts, std::int64_t maxAge) const {
        for (const auto& frame : ready)
            if (frame && within(pts, frame->ptsUs, maxAge)) return *frame;
        return {};
    }
    Frame after(std::int64_t pts, std::int64_t maxLead) const {
        for (auto it = ready.rbegin(); it != ready.rend(); ++it)
            if (*it && (*it)->ptsUs > pts && within((*it)->ptsUs, pts, maxLead)) return **it;
        return {};
    }
private:
    static bool within(std::int64_t next, std::int64_t prev, std::int64_t limit) {
        return limit >= 0 && next >= prev &&
            static_cast<std::uint64_t>(next) - static_cast<std::uint64_t>(prev) <= static_cast<std::uint64_t>(limit);
    }
    std::uint64_t generation{};
    std::array<std::optional<Frame>, 2> ready{};
};
}
