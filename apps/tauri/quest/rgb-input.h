#pragma once

#include "buffer-import.h"

enum mm_rgb_transfer {
    MM_RGB_TRANSFER_SDR = 0,
    MM_RGB_TRANSFER_PQ = 1,
};

struct mm_rgb_crop {
    uint32_t left;
    uint32_t top;
    uint32_t width;
    uint32_t height;
};

struct mm_rgb_push {
    uint32_t width;
    uint32_t height;
    float crop_offset[2];
    float crop_scale[2];
    uint32_t transfer;
};

struct mm_rgb_context {
    VkShaderModule module;
    VkPipelineCache cache;
};

struct mm_rgb_input {
    struct mm_buffer_sampler sampler;
    VkImageView view;
    VkDescriptorPool pool;
    VkDescriptorSet set;
    VkPipelineLayout layout;
    VkPipeline pipeline;
    struct mm_rgb_push params;
    uint64_t pipeline_builds;
};

VkResult mm_create_rgb_context(VkDevice device, const uint32_t *spirv, size_t bytes, struct mm_rgb_context *context);
void mm_destroy_rgb_context(VkDevice device, struct mm_rgb_context *context);

// Zero-initialize input before first use. Wait for submission and release the image
// before rebinding. The context owns the same shader for this input's lifetime.
VkResult mm_bind_rgb_input(VkDevice device, const struct mm_rgb_context *context,
                           const struct mm_sampled_buffer *source, VkDescriptorBufferInfo output,
                           uint32_t width, uint32_t height, const struct mm_rgb_crop *crop,
                           uint32_t source_width, uint32_t source_height, enum mm_rgb_transfer transfer,
                           struct mm_rgb_input *input);
// The caller waits for the producer before submission and retains both resources until completion.
// The destination contains three contiguous float32 planes in the shader's declared channel order.
void mm_record_rgb_input(VkCommandBuffer command, uint32_t family, VkImage source, const struct mm_rgb_input *input);
void mm_release_rgb_image(VkDevice device, struct mm_rgb_input *input);
void mm_destroy_rgb_input(VkDevice device, struct mm_rgb_input *input);
