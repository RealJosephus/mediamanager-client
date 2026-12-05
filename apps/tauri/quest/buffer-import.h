#pragma once

#include "compute.h"
#include <vulkan/vulkan_android.h>

struct mm_buffer_import {
    const char *operation;
    VkFormat format;
    uint64_t external_format;
    VkDeviceSize allocation_size;
    uint32_t memory_types;
};

VkResult mm_check_buffer_import(VkInstance instance, VkPhysicalDevice gpu, int family,
                                struct AHardwareBuffer *buffer, uint32_t width, uint32_t height,
                                struct mm_buffer_import *report);
