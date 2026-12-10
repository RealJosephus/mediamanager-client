// SPDX-License-Identifier: GPL-3.0-or-later
#include "depth-history.h"

namespace spatial_depth {

bool DepthHistory::complete(DepthRequest request, const ncnn::VkMat& map) {
    return !map.empty() && FrameHistory::complete(request, map);
}

}
