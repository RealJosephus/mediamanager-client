// SPDX-License-Identifier: GPL-3.0-or-later
#include "android-input.h"
#include <allocator.h>

namespace zipdepth {

AndroidInput::~AndroidInput() {
    VkDevice device = gpu.vkdevice();
    vkDestroyCommandPool(device, pool, nullptr);
    mm_destroy_rgb_input(device, &conversion);
    mm_release_sampled_buffer(device, &source);
}

static int32_t colorAspect(AMediaFormat* output, AMediaFormat* track, const char* key) {
    int32_t value = 0;
    if (output && AMediaFormat_getInt32(output, key, &value) && value != 0) return value;
    return track && AMediaFormat_getInt32(track, key, &value) ? value : 0;
}

VkResult AndroidInput::record(AHardwareBuffer* buffer, int32_t dataspace, AMediaFormat* decodedFormat, AMediaFormat* trackFormat,
                              ncnn::VkAllocator& allocator, ncnn::VkCompute& inference) {
    if (!rgb.empty() || !buffer) return VK_ERROR_INITIALIZATION_FAILED;
    if (!gpu.info.support_VK_ANDROID_external_memory_android_hardware_buffer() || !gpu.info.support_VK_EXT_queue_family_foreign())
        return VK_ERROR_EXTENSION_NOT_PRESENT;
    AHardwareBuffer_Desc desc{};
    AHardwareBuffer_describe(buffer, &desc);
    if (desc.layers != 1 || !(desc.usage & AHARDWAREBUFFER_USAGE_GPU_SAMPLED_IMAGE) || (desc.usage & AHARDWAREBUFFER_USAGE_PROTECTED_CONTENT))
        return VK_ERROR_FORMAT_NOT_SUPPORTED;

    constexpr int width = 512, height = 288;
    rgb.create(width, height, 3, sizeof(float), 1, &allocator);
    if (rgb.empty()) return VK_ERROR_OUT_OF_DEVICE_MEMORY;
    if (rgb.cstep != width * height) return VK_ERROR_INITIALIZATION_FAILED;
    const VkDevice device = gpu.vkdevice();
    const uint32_t family = gpu.info.compute_queue_family_index();
    mm_buffer_import report{};
    const int32_t standard = colorAspect(decodedFormat, trackFormat, "color-standard");
    const int32_t range = colorAspect(decodedFormat, trackFormat, "color-range");
    VkResult result = mm_import_sampled_buffer(ncnn::get_gpu_instance(), gpu.info.physicalDevice(), device, gpu.info.support_ycbcr_conversion(),
                                                buffer, desc.width, desc.height, mm_decoder_dataspace(dataspace, standard, range), &source, &report);
    if (result != VK_SUCCESS) return result;
    VkDescriptorBufferInfo target{rgb.buffer(), rgb.buffer_offset(), 3 * width * height * sizeof(float)};
    result = mm_create_rgb_input(device, &source, target, width, height, &conversion);
    if (result != VK_SUCCESS) return result;

    VkCommandPoolCreateInfo poolInfo{};
    poolInfo.sType = VK_STRUCTURE_TYPE_COMMAND_POOL_CREATE_INFO;
    poolInfo.flags = VK_COMMAND_POOL_CREATE_TRANSIENT_BIT;
    poolInfo.queueFamilyIndex = family;
    result = vkCreateCommandPool(device, &poolInfo, nullptr, &pool);
    if (result != VK_SUCCESS) return result;
    VkCommandBufferAllocateInfo allocate{};
    allocate.sType = VK_STRUCTURE_TYPE_COMMAND_BUFFER_ALLOCATE_INFO;
    allocate.commandPool = pool;
    allocate.level = VK_COMMAND_BUFFER_LEVEL_SECONDARY;
    allocate.commandBufferCount = 1;
    VkCommandBuffer command;
    result = vkAllocateCommandBuffers(device, &allocate, &command);
    if (result != VK_SUCCESS) return result;
    VkCommandBufferInheritanceInfo inheritance{};
    inheritance.sType = VK_STRUCTURE_TYPE_COMMAND_BUFFER_INHERITANCE_INFO;
    VkCommandBufferBeginInfo begin{};
    begin.sType = VK_STRUCTURE_TYPE_COMMAND_BUFFER_BEGIN_INFO;
    begin.flags = VK_COMMAND_BUFFER_USAGE_ONE_TIME_SUBMIT_BIT;
    begin.pInheritanceInfo = &inheritance;
    result = vkBeginCommandBuffer(command, &begin);
    if (result != VK_SUCCESS) return result;
    mm_record_rgb_input(command, family, source.image, &conversion);
    result = vkEndCommandBuffer(command);
    if (result != VK_SUCCESS) return result;
    inference.record_secondary_compute(command);
    rgb.data->access_flags = VK_ACCESS_SHADER_WRITE_BIT;
    rgb.data->stage_flags = VK_PIPELINE_STAGE_COMPUTE_SHADER_BIT;
    return VK_SUCCESS;
}

}
