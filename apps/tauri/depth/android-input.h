// SPDX-License-Identifier: GPL-3.0-or-later
#pragma once

#include <command.h>
#include <gpu.h>
#include <android/hardware_buffer.h>
#include <media/NdkMediaFormat.h>
#include <string>
extern "C" {
#include "rgb-input.h"
}

namespace spatial_depth {

// Keep the acquired decoder image and this object until the inference command completes.
class AndroidInput {
public:
    explicit AndroidInput(const ncnn::VulkanDevice& gpu) : gpu(gpu) {}
    ~AndroidInput();
    AndroidInput(const AndroidInput&) = delete;
    AndroidInput& operator=(const AndroidInput&) = delete;

    void open(const std::string& preprocess, const ncnn::Option& options);
    // The producer fence must already be signaled. Records the conversion before the graph on the same queue.
    VkResult record(AHardwareBuffer* buffer, int32_t dataspace, AMediaFormat* decodedFormat, AMediaFormat* trackFormat,
                    ncnn::VkAllocator& allocator, ncnn::VkCompute& inference, int targetWidth, int targetHeight);
    // Releases per-frame buffer/descriptor bindings after GPU completion while retaining reusable shader/cache/pool state.
    void resetFrame();
    const ncnn::VkMat& tensor() const { return rgb; }
    uint64_t pipelineBuilds() const { return conversion.pipeline_builds; }
    bool usesYcbcrMatrix() const {
        return conversion.sampler.format.ycbcr &&
               conversion.sampler.format.info.ycbcrModel != VK_SAMPLER_YCBCR_MODEL_CONVERSION_RGB_IDENTITY;
    }

private:
    const ncnn::VulkanDevice& gpu;
    ncnn::VkMat rgb;
    mm_rgb_context rgbContext{};
    mm_sampled_buffer source{};
    mm_rgb_input conversion{};
    VkCommandPool pool = VK_NULL_HANDLE;
    VkCommandBuffer command = VK_NULL_HANDLE;
};

}
