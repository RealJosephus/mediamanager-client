// SPDX-License-Identifier: GPL-3.0-or-later
#pragma once

#include "vulkan-model.h"
#include <android/hardware_buffer.h>

namespace spatial_depth {
// Two binary16 values per RGBA8 texel. EGL reads the same allocation after Vulkan releases it.
class SharedDepth {
public:
    SharedDepth(const ncnn::VulkanDevice& gpu, int modelWidth, int modelHeight)
        : gpu(gpu), width(modelWidth / 2), height(modelHeight) {}
    ~SharedDepth();
    SharedDepth(const SharedDepth&) = delete;
    SharedDepth& operator=(const SharedDepth&) = delete;

    void open();
    void record(ncnn::VkCompute& inference, const ncnn::VkMat& depth);
    AHardwareBuffer* buffer() const { return hardware; }

private:
    const ncnn::VulkanDevice& gpu;
    const uint32_t width, height;
    AHardwareBuffer* hardware = nullptr;
    VkImage image = VK_NULL_HANDLE;
    VkDeviceMemory memory = VK_NULL_HANDLE;
    VkCommandPool pool = VK_NULL_HANDLE;
    VkCommandBuffer copy = VK_NULL_HANDLE;
};
}
