// SPDX-License-Identifier: GPL-3.0-or-later
#pragma once

#include <mat.h>
#include "frame-history.h"

namespace spatial_depth {

using DepthFrame = FrameHistory<ncnn::VkMat>::Frame;

// Owned by the playback thread. Return GPU work here after its completion fence signals.
class DepthHistory : public FrameHistory<ncnn::VkMat> {
public:
    bool complete(DepthRequest request, const ncnn::VkMat& map);
};

}
