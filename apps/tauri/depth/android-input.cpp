// SPDX-License-Identifier: GPL-3.0-or-later
#include "android-input.h"
#include <allocator.h>
#include <stdexcept>

namespace spatial_depth {

void AndroidInput::open(const std::string& preprocess, const ncnn::Option& options) {
    std::vector<uint32_t> spirv;
    if (preprocess.empty() || preprocess.size() > 1024 * 1024 || rgbContext.module ||
        ncnn::compile_spirv_module(preprocess.data(), static_cast<int>(preprocess.size()), options, spirv) != 0 ||
        mm_create_rgb_context(gpu.vkdevice(), spirv.data(), spirv.size() * sizeof(uint32_t), &rgbContext) != VK_SUCCESS)
        throw std::runtime_error("Cannot initialize the selected Vulkan preprocessing shader");
}

AndroidInput::~AndroidInput() {
    VkDevice device = gpu.vkdevice();
    resetFrame();
    if (pool != VK_NULL_HANDLE) vkDestroyCommandPool(device, pool, nullptr);
    mm_destroy_rgb_input(device, &conversion);
    mm_destroy_rgb_context(device, &rgbContext);
}

void AndroidInput::resetFrame() {
    VkDevice device = gpu.vkdevice();
    if (pool != VK_NULL_HANDLE) vkResetCommandPool(device, pool, 0);
    mm_release_rgb_image(device, &conversion);
    mm_release_sampled_buffer(device, &source);
    rgb.release();
}

static int32_t colorAspect(AMediaFormat* output, AMediaFormat* track, const char* key) {
    int32_t value = 0;
    if (output && AMediaFormat_getInt32(output, key, &value) && value != 0) return value;
    return track && AMediaFormat_getInt32(track, key, &value) ? value : 0;
}

static bool readFormatInt(AMediaFormat* output, AMediaFormat* track, const char* key, int32_t* out) {
    if (output && AMediaFormat_getInt32(output, key, out)) return true;
    return track && AMediaFormat_getInt32(track, key, out);
}

static mm_rgb_crop resolveVisibleCrop(AMediaFormat* output, AMediaFormat* track, uint32_t bufferWidth, uint32_t bufferHeight) {
    int32_t left = 0, top = 0, right = 0, bottom = 0;
    if (readFormatInt(output, track, "crop-left", &left) &&
        readFormatInt(output, track, "crop-top", &top) &&
        readFormatInt(output, track, "crop-right", &right) &&
        readFormatInt(output, track, "crop-bottom", &bottom) &&
        left >= 0 && top >= 0 && right >= left && bottom >= top) {
        const uint32_t cropW = static_cast<uint32_t>(right - left) + 1u;
        const uint32_t cropH = static_cast<uint32_t>(bottom - top) + 1u;
        if (static_cast<uint32_t>(left) + cropW <= bufferWidth && static_cast<uint32_t>(top) + cropH <= bufferHeight) {
            return {static_cast<uint32_t>(left), static_cast<uint32_t>(top), cropW, cropH};
        }
    }
    int32_t width = 0, height = 0;
    if (readFormatInt(output, track, AMEDIAFORMAT_KEY_WIDTH, &width) &&
        readFormatInt(output, track, AMEDIAFORMAT_KEY_HEIGHT, &height) &&
        width > 0 && height > 0 &&
        static_cast<uint32_t>(width) <= bufferWidth && static_cast<uint32_t>(height) <= bufferHeight) {
        return {0u, 0u, static_cast<uint32_t>(width), static_cast<uint32_t>(height)};
    }
    return {0u, 0u, bufferWidth, bufferHeight};
}

static mm_rgb_transfer resolveTransfer(int32_t dataspace, AMediaFormat* output, AMediaFormat* track) {
    constexpr int32_t kDataspaceTransferMask = 31 << 22;
    constexpr int32_t kDataspaceTransferSt2084 = 7 << 22;
    const int32_t transferBits = dataspace & kDataspaceTransferMask;
    if (transferBits == kDataspaceTransferSt2084) return MM_RGB_TRANSFER_PQ;
    if (transferBits == 0 && colorAspect(output, track, "color-transfer") == 6) return MM_RGB_TRANSFER_PQ;
    return MM_RGB_TRANSFER_SDR;
}

VkResult AndroidInput::record(AHardwareBuffer* buffer, int32_t dataspace, AMediaFormat* decodedFormat, AMediaFormat* trackFormat,
                              ncnn::VkAllocator& allocator, ncnn::VkCompute& inference, int targetWidth, int targetHeight) {
    if (!rgbContext.module || !rgb.empty() || !buffer || targetWidth <= 0 || targetHeight <= 0) return VK_ERROR_INITIALIZATION_FAILED;
    if (!gpu.info.support_VK_ANDROID_external_memory_android_hardware_buffer() || !gpu.info.support_VK_EXT_queue_family_foreign())
        return VK_ERROR_EXTENSION_NOT_PRESENT;
    AHardwareBuffer_Desc desc{};
    AHardwareBuffer_describe(buffer, &desc);
    if (desc.layers != 1 || !(desc.usage & AHARDWAREBUFFER_USAGE_GPU_SAMPLED_IMAGE) || (desc.usage & AHARDWAREBUFFER_USAGE_PROTECTED_CONTENT))
        return VK_ERROR_FORMAT_NOT_SUPPORTED;

    const int width = targetWidth, height = targetHeight;
    rgb.create(width, height, 3, sizeof(float), 1, &allocator);
    if (rgb.empty()) return VK_ERROR_OUT_OF_DEVICE_MEMORY;
    if (rgb.cstep != static_cast<size_t>(width) * static_cast<size_t>(height)) return VK_ERROR_INITIALIZATION_FAILED;
    const VkDevice device = gpu.vkdevice();
    const uint32_t family = gpu.info.compute_queue_family_index();
    mm_buffer_import report{};
    const int32_t standard = colorAspect(decodedFormat, trackFormat, "color-standard");
    const int32_t range = colorAspect(decodedFormat, trackFormat, "color-range");
    VkResult result = mm_import_sampled_buffer(ncnn::get_gpu_instance(), gpu.info.physicalDevice(), device, gpu.info.support_ycbcr_conversion(),
                                                buffer, desc.width, desc.height, mm_decoder_dataspace(dataspace, standard, range), &source, &report);
    if (result != VK_SUCCESS) return result;
    const mm_rgb_crop crop = resolveVisibleCrop(decodedFormat, trackFormat, desc.width, desc.height);
    const mm_rgb_transfer transfer = resolveTransfer(dataspace, decodedFormat, trackFormat);
    VkDescriptorBufferInfo target{rgb.buffer(), rgb.buffer_offset(), 3u * static_cast<size_t>(width) * static_cast<size_t>(height) * sizeof(float)};
    result = mm_bind_rgb_input(device, &rgbContext, &source, target, static_cast<uint32_t>(width), static_cast<uint32_t>(height),
                               &crop, desc.width, desc.height, transfer, &conversion);
    if (result != VK_SUCCESS) return result;

    if (pool == VK_NULL_HANDLE) {
        VkCommandPoolCreateInfo poolInfo{};
        poolInfo.sType = VK_STRUCTURE_TYPE_COMMAND_POOL_CREATE_INFO;
        poolInfo.flags = VK_COMMAND_POOL_CREATE_TRANSIENT_BIT;
        poolInfo.queueFamilyIndex = family;
        result = vkCreateCommandPool(device, &poolInfo, nullptr, &pool);
        if (result != VK_SUCCESS) return result;
    }
    VkCommandBufferAllocateInfo allocate{};
    allocate.sType = VK_STRUCTURE_TYPE_COMMAND_BUFFER_ALLOCATE_INFO;
    allocate.commandPool = pool;
    allocate.level = VK_COMMAND_BUFFER_LEVEL_SECONDARY;
    allocate.commandBufferCount = 1;
    if (!command) {
        result = vkAllocateCommandBuffers(device, &allocate, &command);
        if (result != VK_SUCCESS) return result;
    }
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
