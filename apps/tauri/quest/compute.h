#pragma once

#include <stdbool.h>
#include <vulkan/vulkan.h>

struct mm_compute_device {
    VkPhysicalDeviceProperties properties;
    bool arithmetic16, storage16, android_buffer, foreign_queue, ycbcr, swapchain;
    int compute_family, general_compute_family;
};

VkResult mm_read_compute_device(VkInstance instance, VkPhysicalDevice gpu, struct mm_compute_device *out);
VkResult mm_open_compute_gpu(VkInstance *instance, VkPhysicalDevice *gpu);
