// SPDX-License-Identifier: GPL-3.0-or-later
#pragma once

#include "vulkan-model.h"
#include <android/hardware_buffer.h>
#include <media/NdkImageReader.h>
#include <vector>

namespace spatial_depth {
// The Android buffer queue publishes two binary16 values per RGBA8 texel.
// The worker owns the acquired image until GLES finishes and submits the next job.
class SharedDepth {
public:
    SharedDepth(const ncnn::VulkanDevice& gpu, int modelWidth, int modelHeight)
        : gpu(gpu), width(modelWidth / 2), height(modelHeight) {}
    ~SharedDepth();
    SharedDepth(const SharedDepth&) = delete;
    SharedDepth& operator=(const SharedDepth&) = delete;

    void open();
    void record(ncnn::VkCompute& inference, const ncnn::VkMat& depth);
    void publish();
    AHardwareBuffer* buffer() const { return hardware; }

private:
    const ncnn::VulkanDevice& gpu;
    const uint32_t width, height;
    AHardwareBuffer* hardware = nullptr;
    AImageReader* reader = nullptr;
    AImage* acquired = nullptr;
    VkSurfaceKHR surface = VK_NULL_HANDLE;
    VkSwapchainKHR swapchain = VK_NULL_HANDLE;
    VkFence available = VK_NULL_HANDLE;
    std::vector<VkImage> images;
    uint32_t index{};
    VkCommandPool pool = VK_NULL_HANDLE;
    VkCommandBuffer copy = VK_NULL_HANDLE;
};
}
