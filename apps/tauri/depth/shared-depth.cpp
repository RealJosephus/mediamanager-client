// SPDX-License-Identifier: GPL-3.0-or-later
#include "shared-depth.h"
#include <vulkan/vulkan_android.h>
#include <stdexcept>
#include <string>

namespace spatial_depth {
namespace {
void check(VkResult result, const char* operation) {
    if (result != VK_SUCCESS) throw std::runtime_error(std::string(operation) + " (Vulkan " + std::to_string(result) + ")");
}
}

void SharedDepth::open() {
    VkDevice device = gpu.vkdevice();
    AHardwareBuffer_Desc desc{};
    desc.width = width;
    desc.height = height;
    desc.layers = 1;
    desc.format = AHARDWAREBUFFER_FORMAT_R8G8B8A8_UNORM;
    desc.usage = AHARDWAREBUFFER_USAGE_GPU_SAMPLED_IMAGE | AHARDWAREBUFFER_USAGE_GPU_COLOR_OUTPUT;
    if (AHardwareBuffer_allocate(&desc, &hardware) != 0) throw std::runtime_error("Cannot allocate the shared depth texture");
    auto query = reinterpret_cast<PFN_vkGetAndroidHardwareBufferPropertiesANDROID>(
        vkGetDeviceProcAddr(device, "vkGetAndroidHardwareBufferPropertiesANDROID"));
    if (!query) throw std::runtime_error("Vulkan hardware buffer import is unavailable");
    VkAndroidHardwareBufferFormatPropertiesANDROID format{};
    format.sType = VK_STRUCTURE_TYPE_ANDROID_HARDWARE_BUFFER_FORMAT_PROPERTIES_ANDROID;
    VkAndroidHardwareBufferPropertiesANDROID props{};
    props.sType = VK_STRUCTURE_TYPE_ANDROID_HARDWARE_BUFFER_PROPERTIES_ANDROID;
    props.pNext = &format;
    check(query(device, hardware, &props), "Inspecting the shared depth texture");
    if (format.format != VK_FORMAT_R8G8B8A8_UNORM || !props.memoryTypeBits)
        throw std::runtime_error("Unsupported shared depth texture format");
    VkExternalMemoryImageCreateInfo external{};
    external.sType = VK_STRUCTURE_TYPE_EXTERNAL_MEMORY_IMAGE_CREATE_INFO;
    external.handleTypes = VK_EXTERNAL_MEMORY_HANDLE_TYPE_ANDROID_HARDWARE_BUFFER_BIT_ANDROID;
    VkImageCreateInfo info{};
    info.sType = VK_STRUCTURE_TYPE_IMAGE_CREATE_INFO;
    info.pNext = &external;
    info.imageType = VK_IMAGE_TYPE_2D;
    info.format = format.format;
    info.extent = {width, height, 1};
    info.mipLevels = info.arrayLayers = 1;
    info.samples = VK_SAMPLE_COUNT_1_BIT;
    info.tiling = VK_IMAGE_TILING_OPTIMAL;
    info.usage = VK_IMAGE_USAGE_TRANSFER_DST_BIT | VK_IMAGE_USAGE_SAMPLED_BIT;
    check(vkCreateImage(device, &info, nullptr, &image), "Creating the shared depth texture");
    VkMemoryDedicatedAllocateInfo dedicated{};
    dedicated.sType = VK_STRUCTURE_TYPE_MEMORY_DEDICATED_ALLOCATE_INFO;
    dedicated.image = image;
    VkImportAndroidHardwareBufferInfoANDROID imported{};
    imported.sType = VK_STRUCTURE_TYPE_IMPORT_ANDROID_HARDWARE_BUFFER_INFO_ANDROID;
    imported.pNext = &dedicated;
    imported.buffer = hardware;
    VkMemoryAllocateInfo alloc{};
    alloc.sType = VK_STRUCTURE_TYPE_MEMORY_ALLOCATE_INFO;
    alloc.pNext = &imported;
    alloc.allocationSize = props.allocationSize;
    alloc.memoryTypeIndex = __builtin_ctz(props.memoryTypeBits);
    check(vkAllocateMemory(device, &alloc, nullptr, &memory), "Importing shared depth memory");
    check(vkBindImageMemory(device, image, memory, 0), "Binding shared depth memory");
    VkCommandPoolCreateInfo poolInfo{};
    poolInfo.sType = VK_STRUCTURE_TYPE_COMMAND_POOL_CREATE_INFO;
    poolInfo.queueFamilyIndex = gpu.info.compute_queue_family_index();
    check(vkCreateCommandPool(device, &poolInfo, nullptr, &pool), "Creating the depth transfer pool");
    VkCommandBufferAllocateInfo cmd{};
    cmd.sType = VK_STRUCTURE_TYPE_COMMAND_BUFFER_ALLOCATE_INFO;
    cmd.commandPool = pool;
    cmd.level = VK_COMMAND_BUFFER_LEVEL_SECONDARY;
    cmd.commandBufferCount = 1;
    check(vkAllocateCommandBuffers(device, &cmd, &copy), "Allocating the depth transfer command");
}

void SharedDepth::record(ncnn::VkCompute& inference, const ncnn::VkMat& depth) {
    if (depth.empty() || depth.elembits() != 16 || depth.elempack != 1 || depth.w != int(width * 2) ||
        depth.h != int(height) || depth.c != 1 || depth.buffer_offset() % 4)
        throw std::runtime_error("Unexpected FP16 inverse-depth layout");
    check(vkResetCommandPool(gpu.vkdevice(), pool, 0), "Resetting the depth transfer pool");
    VkCommandBufferInheritanceInfo inheritance{};
    inheritance.sType = VK_STRUCTURE_TYPE_COMMAND_BUFFER_INHERITANCE_INFO;
    VkCommandBufferBeginInfo begin{};
    begin.sType = VK_STRUCTURE_TYPE_COMMAND_BUFFER_BEGIN_INFO;
    begin.flags = VK_COMMAND_BUFFER_USAGE_ONE_TIME_SUBMIT_BIT;
    begin.pInheritanceInfo = &inheritance;
    check(vkBeginCommandBuffer(copy, &begin), "Starting the depth transfer");
    const auto family = gpu.info.compute_queue_family_index();
    VkMemoryBarrier map{};
    map.sType = VK_STRUCTURE_TYPE_MEMORY_BARRIER;
    map.srcAccessMask = VK_ACCESS_MEMORY_WRITE_BIT;
    map.dstAccessMask = VK_ACCESS_TRANSFER_READ_BIT;
    VkImageMemoryBarrier barrier{};
    barrier.sType = VK_STRUCTURE_TYPE_IMAGE_MEMORY_BARRIER;
    barrier.oldLayout = VK_IMAGE_LAYOUT_UNDEFINED; // The transfer replaces all texels.
    barrier.newLayout = VK_IMAGE_LAYOUT_TRANSFER_DST_OPTIMAL;
    barrier.srcQueueFamilyIndex = VK_QUEUE_FAMILY_FOREIGN_EXT;
    barrier.dstQueueFamilyIndex = family;
    barrier.dstAccessMask = VK_ACCESS_TRANSFER_WRITE_BIT;
    barrier.image = image;
    barrier.subresourceRange = {VK_IMAGE_ASPECT_COLOR_BIT, 0, 1, 0, 1};
    vkCmdPipelineBarrier(copy, VK_PIPELINE_STAGE_ALL_COMMANDS_BIT, VK_PIPELINE_STAGE_TRANSFER_BIT, 0,
                         1, &map, 0, nullptr, 1, &barrier);
    VkBufferImageCopy region{};
    region.bufferOffset = depth.buffer_offset();
    region.imageSubresource = {VK_IMAGE_ASPECT_COLOR_BIT, 0, 0, 1};
    region.imageExtent = {width, height, 1};
    vkCmdCopyBufferToImage(copy, depth.buffer(), image, VK_IMAGE_LAYOUT_TRANSFER_DST_OPTIMAL, 1, &region);
    barrier.oldLayout = VK_IMAGE_LAYOUT_TRANSFER_DST_OPTIMAL;
    barrier.newLayout = VK_IMAGE_LAYOUT_GENERAL;
    barrier.srcQueueFamilyIndex = family;
    barrier.dstQueueFamilyIndex = VK_QUEUE_FAMILY_FOREIGN_EXT;
    barrier.srcAccessMask = VK_ACCESS_TRANSFER_WRITE_BIT;
    barrier.dstAccessMask = 0;
    vkCmdPipelineBarrier(copy, VK_PIPELINE_STAGE_TRANSFER_BIT, VK_PIPELINE_STAGE_BOTTOM_OF_PIPE_BIT, 0,
                         0, nullptr, 0, nullptr, 1, &barrier);
    check(vkEndCommandBuffer(copy), "Finishing the depth transfer");
    inference.record_secondary_compute(copy);
}

SharedDepth::~SharedDepth() {
    VkDevice device = gpu.vkdevice();
    vkDestroyCommandPool(device, pool, nullptr);
    vkDestroyImage(device, image, nullptr);
    vkFreeMemory(device, memory, nullptr);
    if (hardware) AHardwareBuffer_release(hardware);
}
}
