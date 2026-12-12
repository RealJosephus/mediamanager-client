#include "rgb-input.h"

_Static_assert(sizeof(struct mm_rgb_push) == 28, "Invalid RGB compute push constant layout");

VkResult mm_create_rgb_context(VkDevice device, const uint32_t *spirv, size_t bytes, struct mm_rgb_context *context)
{
    *context = (struct mm_rgb_context){0};
    VkShaderModuleCreateInfo module_info = {.sType = VK_STRUCTURE_TYPE_SHADER_MODULE_CREATE_INFO,
        .codeSize = bytes, .pCode = spirv};
    if (!spirv || !bytes || bytes % sizeof(uint32_t)) return VK_ERROR_INITIALIZATION_FAILED;
    VkResult result = vkCreateShaderModule(device, &module_info, NULL, &context->module);
    if (result != VK_SUCCESS) return result;
    VkPipelineCacheCreateInfo cache_info = {.sType = VK_STRUCTURE_TYPE_PIPELINE_CACHE_CREATE_INFO};
    result = vkCreatePipelineCache(device, &cache_info, NULL, &context->cache);
    if (result != VK_SUCCESS) {
        vkDestroyShaderModule(device, context->module, NULL);
        *context = (struct mm_rgb_context){0};
    }
    return result;
}

void mm_destroy_rgb_context(VkDevice device, struct mm_rgb_context *context)
{
    if (context->cache) vkDestroyPipelineCache(device, context->cache, NULL);
    if (context->module) vkDestroyShaderModule(device, context->module, NULL);
    *context = (struct mm_rgb_context){0};
}

void mm_release_rgb_image(VkDevice device, struct mm_rgb_input *input)
{
    if (input->view) vkDestroyImageView(device, input->view, NULL);
    input->view = VK_NULL_HANDLE;
}

void mm_destroy_rgb_input(VkDevice device, struct mm_rgb_input *input)
{
    vkDestroyPipeline(device, input->pipeline, NULL);
    vkDestroyPipelineLayout(device, input->layout, NULL);
    vkDestroyDescriptorPool(device, input->pool, NULL);
    mm_release_rgb_image(device, input);
    mm_destroy_buffer_sampler(device, &input->sampler);
    *input = (struct mm_rgb_input){0};
}

static VkResult create_pipeline(VkDevice device, const struct mm_rgb_context *context,
                                const struct mm_sampling_format *format, struct mm_rgb_input *input)
{
    VkResult result = mm_create_buffer_sampler(device, format, &input->sampler);
    if (result != VK_SUCCESS) return result;
    uint32_t sampler_count = format->sampler_descriptors ? format->sampler_descriptors : 1;
    VkDescriptorPoolSize sizes[] = {{VK_DESCRIPTOR_TYPE_COMBINED_IMAGE_SAMPLER, sampler_count},
                                    {VK_DESCRIPTOR_TYPE_STORAGE_BUFFER, 1}};
    VkDescriptorPoolCreateInfo pool = {.sType = VK_STRUCTURE_TYPE_DESCRIPTOR_POOL_CREATE_INFO,
        .maxSets = 1, .poolSizeCount = 2, .pPoolSizes = sizes};
    VkDescriptorPool pool_handle;
    result = vkCreateDescriptorPool(device, &pool, NULL, &pool_handle);
    if (result != VK_SUCCESS) goto fail;
    input->pool = pool_handle;
    VkDescriptorSetAllocateInfo alloc = {.sType = VK_STRUCTURE_TYPE_DESCRIPTOR_SET_ALLOCATE_INFO,
        .descriptorPool = input->pool, .descriptorSetCount = 1, .pSetLayouts = &input->sampler.layout};
    result = vkAllocateDescriptorSets(device, &alloc, &input->set);
    if (result != VK_SUCCESS) goto fail;
    VkPushConstantRange range = {.stageFlags = VK_SHADER_STAGE_COMPUTE_BIT, .size = sizeof(input->params)};
    VkPipelineLayoutCreateInfo layout = {.sType = VK_STRUCTURE_TYPE_PIPELINE_LAYOUT_CREATE_INFO, .setLayoutCount = 1,
        .pSetLayouts = &input->sampler.layout, .pushConstantRangeCount = 1, .pPushConstantRanges = &range};
    VkPipelineLayout layout_handle;
    result = vkCreatePipelineLayout(device, &layout, NULL, &layout_handle);
    if (result != VK_SUCCESS) goto fail;
    input->layout = layout_handle;
    VkComputePipelineCreateInfo pipeline = {.sType = VK_STRUCTURE_TYPE_COMPUTE_PIPELINE_CREATE_INFO, .layout = input->layout,
        .stage = {.sType = VK_STRUCTURE_TYPE_PIPELINE_SHADER_STAGE_CREATE_INFO, .stage = VK_SHADER_STAGE_COMPUTE_BIT,
                  .module = context->module, .pName = "main"}};
    result = vkCreateComputePipelines(device, context->cache, 1, &pipeline, NULL, &input->pipeline);
    if (result == VK_SUCCESS) {
        ++input->pipeline_builds;
        return result;
    }
fail:
    mm_destroy_rgb_input(device, input);
    return result;
}

VkResult mm_bind_rgb_input(VkDevice device, const struct mm_rgb_context *context,
                           const struct mm_sampled_buffer *source, VkDescriptorBufferInfo output,
                           uint32_t width, uint32_t height, const struct mm_rgb_crop *crop,
                           uint32_t source_width, uint32_t source_height, enum mm_rgb_transfer transfer,
                           struct mm_rgb_input *input)
{
    uint64_t pixels = (uint64_t)width * height;
    if (!context || !context->module || input->view || !source || !source->image || !pixels ||
        pixels > UINT32_MAX / 3 || !output.buffer || output.range < 3 * sizeof(float) * pixels)
        return VK_ERROR_INITIALIZATION_FAILED;
    if (input->pipeline && !mm_same_sampling_format(&source->format, &input->sampler.format)) {
        uint64_t builds = input->pipeline_builds;
        mm_destroy_rgb_input(device, input);
        input->pipeline_builds = builds;
    }
    if (!input->pipeline) {
        VkResult created = create_pipeline(device, context, &source->format, input);
        if (created != VK_SUCCESS) return created;
    }
    VkImageView view;
    VkResult result = mm_create_buffer_view(device, source, &input->sampler, &view);
    if (result != VK_SUCCESS) return result;
    input->view = view;
    input->params = (struct mm_rgb_push){
        .width = width, .height = height, .crop_scale = {1.0f, 1.0f}, .transfer = (uint32_t)transfer,
    };
    if (crop && source_width > 0 && source_height > 0 &&
        crop->width > 0 && crop->height > 0 &&
        crop->left <= source_width && crop->top <= source_height &&
        crop->width <= source_width - crop->left && crop->height <= source_height - crop->top) {
        input->params.crop_offset[0] = (float)crop->left / (float)source_width;
        input->params.crop_offset[1] = (float)crop->top / (float)source_height;
        input->params.crop_scale[0] = (float)crop->width / (float)source_width;
        input->params.crop_scale[1] = (float)crop->height / (float)source_height;
    }
    VkDescriptorImageInfo image = {.imageView = input->view, .imageLayout = VK_IMAGE_LAYOUT_SHADER_READ_ONLY_OPTIMAL};
    VkWriteDescriptorSet bindings[] = {
        {.sType = VK_STRUCTURE_TYPE_WRITE_DESCRIPTOR_SET, .dstSet = input->set, .dstBinding = 0,
         .descriptorCount = 1, .descriptorType = VK_DESCRIPTOR_TYPE_COMBINED_IMAGE_SAMPLER, .pImageInfo = &image},
        {.sType = VK_STRUCTURE_TYPE_WRITE_DESCRIPTOR_SET, .dstSet = input->set, .dstBinding = 1,
         .descriptorCount = 1, .descriptorType = VK_DESCRIPTOR_TYPE_STORAGE_BUFFER, .pBufferInfo = &output}};
    vkUpdateDescriptorSets(device, 2, bindings, 0, NULL);
    return VK_SUCCESS;
}

void mm_record_rgb_input(VkCommandBuffer command, uint32_t family, VkImage source, const struct mm_rgb_input *input)
{
    VkImageMemoryBarrier image = {.sType = VK_STRUCTURE_TYPE_IMAGE_MEMORY_BARRIER,
        .srcQueueFamilyIndex = VK_QUEUE_FAMILY_FOREIGN_EXT, .dstQueueFamilyIndex = family,
        .oldLayout = VK_IMAGE_LAYOUT_GENERAL, .newLayout = VK_IMAGE_LAYOUT_SHADER_READ_ONLY_OPTIMAL,
        .dstAccessMask = VK_ACCESS_SHADER_READ_BIT, .image = source,
        .subresourceRange = {.aspectMask = VK_IMAGE_ASPECT_COLOR_BIT, .levelCount = 1, .layerCount = 1}};
    vkCmdPipelineBarrier(command, VK_PIPELINE_STAGE_TOP_OF_PIPE_BIT, VK_PIPELINE_STAGE_COMPUTE_SHADER_BIT, 0,
                         0, NULL, 0, NULL, 1, &image);
    vkCmdBindPipeline(command, VK_PIPELINE_BIND_POINT_COMPUTE, input->pipeline);
    vkCmdBindDescriptorSets(command, VK_PIPELINE_BIND_POINT_COMPUTE, input->layout, 0, 1, &input->set, 0, NULL);
    vkCmdPushConstants(command, input->layout, VK_SHADER_STAGE_COMPUTE_BIT, 0, sizeof(input->params), &input->params);
    vkCmdDispatch(command, (input->params.width + 7) / 8, (input->params.height + 7) / 8, 1);
    image.srcQueueFamilyIndex = family;
    image.dstQueueFamilyIndex = VK_QUEUE_FAMILY_FOREIGN_EXT;
    image.oldLayout = VK_IMAGE_LAYOUT_SHADER_READ_ONLY_OPTIMAL;
    image.newLayout = VK_IMAGE_LAYOUT_GENERAL;
    image.srcAccessMask = VK_ACCESS_SHADER_READ_BIT;
    image.dstAccessMask = 0;
    VkMemoryBarrier tensor = {.sType = VK_STRUCTURE_TYPE_MEMORY_BARRIER,
        .srcAccessMask = VK_ACCESS_SHADER_WRITE_BIT, .dstAccessMask = VK_ACCESS_SHADER_READ_BIT};
    vkCmdPipelineBarrier(command, VK_PIPELINE_STAGE_COMPUTE_SHADER_BIT, VK_PIPELINE_STAGE_COMPUTE_SHADER_BIT, 0,
                         1, &tensor, 0, NULL, 1, &image);
}
