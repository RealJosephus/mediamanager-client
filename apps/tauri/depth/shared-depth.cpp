// SPDX-License-Identifier: GPL-3.0-or-later
#include "shared-depth.h"
#include <vulkan/vulkan_android.h>
#include <algorithm>
#include <chrono>
#include <thread>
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
    const auto physical = gpu.info.physicalDevice();
    // Using WSI here makes the producer transfer and consumer acquisition visible
    // to both drivers, including Android systems with separate Vulkan and GLES stores.
    if (AImageReader_newWithUsage(width, height, AIMAGE_FORMAT_RGBA_8888, AHARDWAREBUFFER_USAGE_GPU_SAMPLED_IMAGE,
                                  2, &reader) != AMEDIA_OK)
        throw std::runtime_error("Cannot create the depth image queue");
    ANativeWindow* window = nullptr;
    if (AImageReader_getWindow(reader, &window) != AMEDIA_OK || !window)
        throw std::runtime_error("Missing depth queue surface");
    VkAndroidSurfaceCreateInfoKHR surfaceInfo{};
    surfaceInfo.sType = VK_STRUCTURE_TYPE_ANDROID_SURFACE_CREATE_INFO_KHR;
    surfaceInfo.window = window;
    check(vkCreateAndroidSurfaceKHR(ncnn::get_gpu_instance(), &surfaceInfo, nullptr, &surface), "Creating the depth queue surface");
    VkBool32 supported = VK_FALSE;
    check(vkGetPhysicalDeviceSurfaceSupportKHR(physical, gpu.info.compute_queue_family_index(), surface, &supported),
          "Checking depth queue support");
    if (!supported) throw std::runtime_error("The compute queue cannot present depth images");
    VkSurfaceCapabilitiesKHR caps{};
    check(vkGetPhysicalDeviceSurfaceCapabilitiesKHR(physical, surface, &caps), "Inspecting depth queue capabilities");
    const VkImageUsageFlags usage = VK_IMAGE_USAGE_TRANSFER_DST_BIT | VK_IMAGE_USAGE_COLOR_ATTACHMENT_BIT;
    if ((caps.supportedUsageFlags & usage) != usage || width < caps.minImageExtent.width || height < caps.minImageExtent.height ||
        width > caps.maxImageExtent.width || height > caps.maxImageExtent.height)
        throw std::runtime_error("Depth surface does not support full-size GPU transfers");
    uint32_t count = 0;
    check(vkGetPhysicalDeviceSurfaceFormatsKHR(physical, surface, &count, nullptr), "Counting depth surface formats");
    std::vector<VkSurfaceFormatKHR> formats(count);
    check(vkGetPhysicalDeviceSurfaceFormatsKHR(physical, surface, &count, formats.data()), "Reading depth surface formats");
    auto format = std::find_if(formats.begin(), formats.end(), [](VkSurfaceFormatKHR f) {
        return f.format == VK_FORMAT_R8G8B8A8_UNORM && f.colorSpace == VK_COLOR_SPACE_SRGB_NONLINEAR_KHR;
    });
    if (format == formats.end()) throw std::runtime_error("Missing unorm RGBA depth transfer format");
    VkSwapchainCreateInfoKHR chain{};
    chain.sType = VK_STRUCTURE_TYPE_SWAPCHAIN_CREATE_INFO_KHR;
    chain.surface = surface;
    chain.minImageCount = caps.minImageCount;
    chain.imageFormat = format->format;
    chain.imageColorSpace = format->colorSpace;
    chain.imageExtent = {width, height};
    chain.imageArrayLayers = 1;
    chain.imageUsage = usage;
    chain.imageSharingMode = VK_SHARING_MODE_EXCLUSIVE;
    chain.preTransform = VK_SURFACE_TRANSFORM_IDENTITY_BIT_KHR;
    chain.compositeAlpha = caps.supportedCompositeAlpha & VK_COMPOSITE_ALPHA_INHERIT_BIT_KHR
        ? VK_COMPOSITE_ALPHA_INHERIT_BIT_KHR : VK_COMPOSITE_ALPHA_OPAQUE_BIT_KHR;
    chain.presentMode = VK_PRESENT_MODE_FIFO_KHR;
    check(vkCreateSwapchainKHR(device, &chain, nullptr, &swapchain), "Creating the depth swapchain");
    check(vkGetSwapchainImagesKHR(device, swapchain, &count, nullptr), "Counting depth images");
    images.resize(count);
    check(vkGetSwapchainImagesKHR(device, swapchain, &count, images.data()), "Reading depth images");
    VkFenceCreateInfo fence{};
    fence.sType = VK_STRUCTURE_TYPE_FENCE_CREATE_INFO;
    check(vkCreateFence(device, &fence, nullptr, &available), "Creating the depth acquisition fence");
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
    if (acquired) {
        AImage_delete(acquired);
        acquired = nullptr;
        hardware = nullptr;
    }
    const auto device = gpu.vkdevice();
    check(vkResetFences(device, 1, &available), "Resetting the depth acquisition fence");
    constexpr uint64_t timeoutNs = 5000000000;
    auto next = vkAcquireNextImageKHR(device, swapchain, timeoutNs, VK_NULL_HANDLE, available, &index);
    if (next != VK_SUBOPTIMAL_KHR) check(next, "Acquiring a depth transfer image");
    check(vkWaitForFences(device, 1, &available, VK_TRUE, timeoutNs), "Waiting for a depth transfer image");
    check(vkResetCommandPool(gpu.vkdevice(), pool, 0), "Resetting the depth transfer pool");
    VkCommandBufferInheritanceInfo inheritance{};
    inheritance.sType = VK_STRUCTURE_TYPE_COMMAND_BUFFER_INHERITANCE_INFO;
    VkCommandBufferBeginInfo begin{};
    begin.sType = VK_STRUCTURE_TYPE_COMMAND_BUFFER_BEGIN_INFO;
    begin.flags = VK_COMMAND_BUFFER_USAGE_ONE_TIME_SUBMIT_BIT;
    begin.pInheritanceInfo = &inheritance;
    check(vkBeginCommandBuffer(copy, &begin), "Starting the depth transfer");
    VkMemoryBarrier map{};
    map.sType = VK_STRUCTURE_TYPE_MEMORY_BARRIER;
    map.srcAccessMask = VK_ACCESS_MEMORY_WRITE_BIT;
    map.dstAccessMask = VK_ACCESS_TRANSFER_READ_BIT;
    VkImageMemoryBarrier barrier{};
    barrier.sType = VK_STRUCTURE_TYPE_IMAGE_MEMORY_BARRIER;
    barrier.oldLayout = VK_IMAGE_LAYOUT_UNDEFINED; // The transfer replaces all texels.
    barrier.newLayout = VK_IMAGE_LAYOUT_TRANSFER_DST_OPTIMAL;
    barrier.srcQueueFamilyIndex = barrier.dstQueueFamilyIndex = VK_QUEUE_FAMILY_IGNORED;
    barrier.dstAccessMask = VK_ACCESS_TRANSFER_WRITE_BIT;
    barrier.image = images[index];
    barrier.subresourceRange = {VK_IMAGE_ASPECT_COLOR_BIT, 0, 1, 0, 1};
    vkCmdPipelineBarrier(copy, VK_PIPELINE_STAGE_ALL_COMMANDS_BIT, VK_PIPELINE_STAGE_TRANSFER_BIT, 0,
                         1, &map, 0, nullptr, 1, &barrier);
    VkBufferImageCopy region{};
    region.bufferOffset = depth.buffer_offset();
    region.imageSubresource = {VK_IMAGE_ASPECT_COLOR_BIT, 0, 0, 1};
    region.imageExtent = {width, height, 1};
    vkCmdCopyBufferToImage(copy, depth.buffer(), images[index], VK_IMAGE_LAYOUT_TRANSFER_DST_OPTIMAL, 1, &region);
    barrier.oldLayout = VK_IMAGE_LAYOUT_TRANSFER_DST_OPTIMAL;
    barrier.newLayout = VK_IMAGE_LAYOUT_PRESENT_SRC_KHR;
    barrier.srcAccessMask = VK_ACCESS_TRANSFER_WRITE_BIT;
    barrier.dstAccessMask = 0;
    vkCmdPipelineBarrier(copy, VK_PIPELINE_STAGE_TRANSFER_BIT, VK_PIPELINE_STAGE_BOTTOM_OF_PIPE_BIT, 0,
                         0, nullptr, 0, nullptr, 1, &barrier);
    check(vkEndCommandBuffer(copy), "Finishing the depth transfer");
    inference.record_secondary_compute(copy);
}

void SharedDepth::publish() {
    // ncnn has already waited for the submission fence, including the final layout transition.
    const auto family = gpu.info.compute_queue_family_index();
    VkQueue queue = gpu.acquire_queue(family);
    if (!queue) throw std::runtime_error("No Vulkan queue for depth presentation");
    VkPresentInfoKHR present{};
    present.sType = VK_STRUCTURE_TYPE_PRESENT_INFO_KHR;
    present.swapchainCount = 1;
    present.pSwapchains = &swapchain;
    present.pImageIndices = &index;
    auto result = vkQueuePresentKHR(queue, &present);
    gpu.reclaim_queue(family, queue);
    if (result != VK_SUBOPTIMAL_KHR) check(result, "Publishing the depth image");
    // Synchronous acquisition consumes the producer fence here, off the XR thread.
    const auto deadline = std::chrono::steady_clock::now() + std::chrono::seconds(5);
    media_status_t status;
    while ((status = AImageReader_acquireNextImage(reader, &acquired)) == AMEDIA_IMGREADER_NO_BUFFER_AVAILABLE &&
            std::chrono::steady_clock::now() < deadline)
        std::this_thread::sleep_for(std::chrono::milliseconds(1));
    if (status != AMEDIA_OK || !acquired || AImage_getHardwareBuffer(acquired, &hardware) != AMEDIA_OK || !hardware)
        throw std::runtime_error("Cannot acquire the published depth buffer");
    AHardwareBuffer_Desc desc{};
    AHardwareBuffer_describe(hardware, &desc);
    if (desc.width != width || desc.height != height || desc.format != AHARDWAREBUFFER_FORMAT_R8G8B8A8_UNORM)
        throw std::runtime_error("Unexpected published depth image layout");
}

SharedDepth::~SharedDepth() {
    VkDevice device = gpu.vkdevice();
    if (acquired) AImage_delete(acquired);
    if (swapchain) vkDeviceWaitIdle(device);
    vkDestroyCommandPool(device, pool, nullptr);
    vkDestroyFence(device, available, nullptr);
    if (swapchain) vkDestroySwapchainKHR(device, swapchain, nullptr);
    if (surface) vkDestroySurfaceKHR(ncnn::get_gpu_instance(), surface, nullptr);
    if (reader) AImageReader_delete(reader);
}
}
