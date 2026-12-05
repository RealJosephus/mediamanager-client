// SPDX-License-Identifier: GPL-3.0-or-later
#pragma once

#include <allocator.h>
#include <command.h>
#include <net.h>

namespace zipdepth {

class VulkanModel {
public:
    static constexpr int width = 512, height = 288;

    explicit VulkanModel(const ncnn::VulkanDevice& gpu);
    VulkanModel(const VulkanModel&) = delete;
    VulkanModel& operator=(const VulkanModel&) = delete;
    bool load(const char* graph, const char* weights, const char* inputName, const char* outputName);
    // The model must outlive the recorded command and the returned depth buffer.
    bool record(const ncnn::VkMat& rgb, ncnn::VkCompute& command, ncnn::VkMat& depth) const;
    const ncnn::Option& options() const { return net.opt; }

private:
    const ncnn::VulkanDevice& gpu;
    ncnn::VkBlobAllocator buffers;
    ncnn::VkStagingAllocator staging;
    ncnn::Net net;
    int input = -1, output = -1;
};

}
