#pragma once

#include "compute.h"
#include <vulkan/vulkan_android.h>

VkResult mm_check_buffer_import(VkInstance instance, VkPhysicalDevice gpu, int family,
                                struct AHardwareBuffer *buffer, uint32_t width, uint32_t height,
                                VkFormat *format);
