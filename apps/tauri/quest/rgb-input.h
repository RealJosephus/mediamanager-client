#pragma once

#include "buffer-import.h"

struct mm_rgb_input {
    VkDescriptorPool pool;
    VkDescriptorSet set;
    VkPipelineLayout layout;
    VkPipeline pipeline;
    uint32_t size[2];
};

VkResult mm_create_rgb_input(VkDevice device, const struct mm_sampled_buffer *source, VkDescriptorBufferInfo output,
                             uint32_t width, uint32_t height, struct mm_rgb_input *input);
// The caller waits for the producer before submission and retains both resources until completion.
// The destination contains three contiguous float32 planes in RGB order.
void mm_record_rgb_input(VkCommandBuffer command, uint32_t family, VkImage source, const struct mm_rgb_input *input);
void mm_destroy_rgb_input(VkDevice device, struct mm_rgb_input *input);
