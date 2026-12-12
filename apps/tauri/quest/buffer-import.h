#pragma once

#include "compute.h"
#include <vulkan/vulkan_android.h>

struct mm_buffer_import {
    const char *operation;
    VkFormat format;
    uint64_t external_format;
    VkDeviceSize allocation_size;
    uint32_t memory_types;
    bool ycbcr;
};

struct mm_sampling_format {
    // The external-format chain is attached only while creating the conversion.
    VkSamplerYcbcrConversionCreateInfo info;
    uint64_t external_format;
    uint32_t sampler_descriptors;
    bool ycbcr;
};

struct mm_sampled_buffer {
    VkImage image;
    VkDeviceMemory memory;
    struct mm_sampling_format format;
};

struct mm_buffer_sampler {
    struct mm_sampling_format format;
    VkSamplerYcbcrConversion conversion;
    VkSampler sampler;
    VkDescriptorSetLayout layout;
};

// Fill absent image metadata from MediaFormat's color-standard and color-range.
int32_t mm_decoder_dataspace(int32_t image_space, int32_t standard, int32_t range);

// The compute layout uses an immutable image sampler at 0 and a storage buffer at 1.
VkResult mm_create_buffer_device(VkInstance instance, VkPhysicalDevice gpu, int family, VkDevice *device, VkBool32 *conversion);
VkResult mm_import_sampled_buffer(VkInstance instance, VkPhysicalDevice gpu, VkDevice device, bool ycbcr_enabled,
                                  struct AHardwareBuffer *buffer, uint32_t width, uint32_t height, int32_t dataspace,
                                  struct mm_sampled_buffer *sampled, struct mm_buffer_import *report);
void mm_release_sampled_buffer(VkDevice device, struct mm_sampled_buffer *sampled);
bool mm_same_sampling_format(const struct mm_sampling_format *a, const struct mm_sampling_format *b);
VkResult mm_create_buffer_sampler(VkDevice device, const struct mm_sampling_format *format, struct mm_buffer_sampler *sampler);
VkResult mm_create_buffer_view(VkDevice device, const struct mm_sampled_buffer *sampled,
                               const struct mm_buffer_sampler *sampler, VkImageView *view);
void mm_destroy_buffer_sampler(VkDevice device, struct mm_buffer_sampler *sampler);

VkResult mm_check_buffer_import(VkInstance instance, VkPhysicalDevice gpu, int family,
                                struct AHardwareBuffer *buffer, uint32_t width, uint32_t height,
                                struct mm_buffer_import *report);
