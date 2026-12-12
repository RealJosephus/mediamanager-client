#define XR_USE_GRAPHICS_API_VULKAN
#include <vulkan/vulkan.h>
#include <openxr/openxr_platform.h>
#include <assert.h>
#include <stdio.h>
#include <stdlib.h>
#include "layers.h"

static void fill_image(const XrGraphicsBindingVulkanKHR *gpu, VkImage image, VkFormat format, bool subtitles)
{
    const uint32_t width = 64, height = 32;
    VkBufferCreateInfo info = {.sType = VK_STRUCTURE_TYPE_BUFFER_CREATE_INFO, .size = width * height * 4,
        .usage = VK_BUFFER_USAGE_TRANSFER_SRC_BIT, .sharingMode = VK_SHARING_MODE_EXCLUSIVE};
    VkBuffer buffer;
    assert(vkCreateBuffer(gpu->device, &info, NULL, &buffer) == VK_SUCCESS);
    VkMemoryRequirements needs;
    vkGetBufferMemoryRequirements(gpu->device, buffer, &needs);
    VkPhysicalDeviceMemoryProperties memory;
    vkGetPhysicalDeviceMemoryProperties(gpu->physicalDevice, &memory);
    const VkMemoryPropertyFlags flags = VK_MEMORY_PROPERTY_HOST_VISIBLE_BIT | VK_MEMORY_PROPERTY_HOST_COHERENT_BIT;
    uint32_t type = 0;
    while (type < memory.memoryTypeCount && (!(needs.memoryTypeBits & (1u << type)) ||
           (memory.memoryTypes[type].propertyFlags & flags) != flags)) type++;
    assert(type < memory.memoryTypeCount);
    VkMemoryAllocateInfo allocation = {.sType = VK_STRUCTURE_TYPE_MEMORY_ALLOCATE_INFO,
        .allocationSize = needs.size, .memoryTypeIndex = type};
    VkDeviceMemory storage;
    assert(vkAllocateMemory(gpu->device, &allocation, NULL, &storage) == VK_SUCCESS);
    assert(vkBindBufferMemory(gpu->device, buffer, storage, 0) == VK_SUCCESS);
    void *mapped;
    assert(vkMapMemory(gpu->device, storage, 0, info.size, 0, &mapped) == VK_SUCCESS);
    uint8_t *pixels = mapped;
    for (uint32_t i = 0; i < width * height; i++) {
        if (subtitles) {
            uint8_t value = i / width >= 22 && i / width < 26 && i % width >= 16 && i % width < 48 ? 128 : 0;
            for (int channel = 0; channel < 4; channel++) pixels[i * 4 + channel] = value;
            continue;
        }
        bool red = i % width < width / 2;
        if (format == VK_FORMAT_B8G8R8A8_SRGB) red = !red;
        pixels[i * 4] = red ? 255 : 0;
        pixels[i * 4 + 1] = 0;
        pixels[i * 4 + 2] = red ? 0 : 255;
        pixels[i * 4 + 3] = 255;
    }
    vkUnmapMemory(gpu->device, storage);
    VkCommandPoolCreateInfo pool_info = {.sType = VK_STRUCTURE_TYPE_COMMAND_POOL_CREATE_INFO, .queueFamilyIndex = gpu->queueFamilyIndex};
    VkCommandPool pool;
    assert(vkCreateCommandPool(gpu->device, &pool_info, NULL, &pool) == VK_SUCCESS);
    VkCommandBufferAllocateInfo alloc = {.sType = VK_STRUCTURE_TYPE_COMMAND_BUFFER_ALLOCATE_INFO,
        .commandPool = pool, .commandBufferCount = 1, .level = VK_COMMAND_BUFFER_LEVEL_PRIMARY};
    VkCommandBuffer cmd;
    assert(vkAllocateCommandBuffers(gpu->device, &alloc, &cmd) == VK_SUCCESS);
    VkCommandBufferBeginInfo begin = {.sType = VK_STRUCTURE_TYPE_COMMAND_BUFFER_BEGIN_INFO};
    assert(vkBeginCommandBuffer(cmd, &begin) == VK_SUCCESS);
    VkImageMemoryBarrier barrier = {.sType = VK_STRUCTURE_TYPE_IMAGE_MEMORY_BARRIER,
        .srcQueueFamilyIndex = VK_QUEUE_FAMILY_IGNORED, .dstQueueFamilyIndex = VK_QUEUE_FAMILY_IGNORED,
        .oldLayout = VK_IMAGE_LAYOUT_UNDEFINED, .newLayout = VK_IMAGE_LAYOUT_TRANSFER_DST_OPTIMAL,
        .dstAccessMask = VK_ACCESS_TRANSFER_WRITE_BIT, .image = image,
        .subresourceRange = {.aspectMask = VK_IMAGE_ASPECT_COLOR_BIT, .levelCount = 1, .layerCount = 1}};
    vkCmdPipelineBarrier(cmd, VK_PIPELINE_STAGE_TOP_OF_PIPE_BIT, VK_PIPELINE_STAGE_TRANSFER_BIT, 0, 0, NULL, 0, NULL, 1, &barrier);
    VkBufferImageCopy copy = {.imageSubresource = {.aspectMask = VK_IMAGE_ASPECT_COLOR_BIT, .layerCount = 1},
        .imageExtent = {width, height, 1}};
    vkCmdCopyBufferToImage(cmd, buffer, image, VK_IMAGE_LAYOUT_TRANSFER_DST_OPTIMAL, 1, &copy);
    barrier.oldLayout = barrier.newLayout;
    barrier.newLayout = VK_IMAGE_LAYOUT_COLOR_ATTACHMENT_OPTIMAL;
    barrier.srcAccessMask = VK_ACCESS_TRANSFER_WRITE_BIT;
    barrier.dstAccessMask = VK_ACCESS_COLOR_ATTACHMENT_READ_BIT | VK_ACCESS_COLOR_ATTACHMENT_WRITE_BIT;
    vkCmdPipelineBarrier(cmd, VK_PIPELINE_STAGE_TRANSFER_BIT, VK_PIPELINE_STAGE_COLOR_ATTACHMENT_OUTPUT_BIT, 0, 0, NULL, 0, NULL, 1, &barrier);
    assert(vkEndCommandBuffer(cmd) == VK_SUCCESS);
    VkQueue queue;
    vkGetDeviceQueue(gpu->device, gpu->queueFamilyIndex, gpu->queueIndex, &queue);
    VkSubmitInfo submit = {.sType = VK_STRUCTURE_TYPE_SUBMIT_INFO, .commandBufferCount = 1, .pCommandBuffers = &cmd};
    assert(vkQueueSubmit(queue, 1, &submit, VK_NULL_HANDLE) == VK_SUCCESS);
    assert(vkQueueWaitIdle(queue) == VK_SUCCESS);
    vkDestroyCommandPool(gpu->device, pool, NULL);
    vkDestroyBuffer(gpu->device, buffer, NULL);
    vkFreeMemory(gpu->device, storage, NULL);
}

static XrSwapchain make_image(XrSession session, const XrGraphicsBindingVulkanKHR *gpu, VkFormat format, bool subtitles)
{
    uint32_t count;
    XrSwapchainCreateInfo create = {.type = XR_TYPE_SWAPCHAIN_CREATE_INFO, .createFlags = XR_SWAPCHAIN_CREATE_STATIC_IMAGE_BIT,
        .usageFlags = XR_SWAPCHAIN_USAGE_COLOR_ATTACHMENT_BIT | XR_SWAPCHAIN_USAGE_TRANSFER_DST_BIT | XR_SWAPCHAIN_USAGE_SAMPLED_BIT,
        .format = format, .width = 64, .height = 32, .arraySize = 1, .faceCount = 1, .mipCount = 1, .sampleCount = 1};
    XrSwapchain chain;
    assert(xrCreateSwapchain(session, &create, &chain) == XR_SUCCESS);
    assert(xrEnumerateSwapchainImages(chain, 0, &count, NULL) == XR_SUCCESS);
    XrSwapchainImageVulkanKHR *images = calloc(count, sizeof(*images));
    assert(images);
    for (uint32_t i = 0; i < count; i++) images[i].type = XR_TYPE_SWAPCHAIN_IMAGE_VULKAN_KHR;
    assert(xrEnumerateSwapchainImages(chain, count, &count, (XrSwapchainImageBaseHeader *)images) == XR_SUCCESS);
    uint32_t index;
    XrSwapchainImageAcquireInfo acquire = {.type = XR_TYPE_SWAPCHAIN_IMAGE_ACQUIRE_INFO};
    XrSwapchainImageWaitInfo wait_image = {.type = XR_TYPE_SWAPCHAIN_IMAGE_WAIT_INFO, .timeout = XR_INFINITE_DURATION};
    XrSwapchainImageReleaseInfo release = {.type = XR_TYPE_SWAPCHAIN_IMAGE_RELEASE_INFO};
    assert(xrAcquireSwapchainImage(chain, &acquire, &index) == XR_SUCCESS);
    assert(xrWaitSwapchainImage(chain, &wait_image) == XR_SUCCESS);
    fill_image(gpu, images[index].image, format, subtitles);
    free(images);
    assert(xrReleaseSwapchainImage(chain, &release) == XR_SUCCESS);
    return chain;
}

void check_stereo_screen(XrSession session, const XrGraphicsBindingVulkanKHR *gpu)
{
    uint32_t count;
    assert(xrEnumerateSwapchainFormats(session, 0, &count, NULL) == XR_SUCCESS);
    int64_t *formats = calloc(count, sizeof(*formats));
    assert(formats && xrEnumerateSwapchainFormats(session, count, &count, formats) == XR_SUCCESS);
    VkFormat format = VK_FORMAT_UNDEFINED;
    for (uint32_t i = 0; i < count; i++) {
        if (formats[i] == VK_FORMAT_R8G8B8A8_SRGB || formats[i] == VK_FORMAT_B8G8R8A8_SRGB) { format = formats[i]; break; }
    }
    free(formats);
    assert(format != VK_FORMAT_UNDEFINED);
    XrSwapchain chain = make_image(session, gpu, format, false);
    XrSwapchain subtitle_chain = make_image(session, gpu, format, true);
    XrReferenceSpaceCreateInfo reference = {.type = XR_TYPE_REFERENCE_SPACE_CREATE_INFO,
        .referenceSpaceType = XR_REFERENCE_SPACE_TYPE_VIEW, .poseInReferenceSpace.orientation.w = 1};
    XrSpace space;
    assert(xrCreateReferenceSpace(session, &reference, &space) == XR_SUCCESS);
    struct mm_movie_layout layout = {.width = 64, .height = 32, .pixel_aspect = 1, .projection = MM_FLAT, .packing = MM_FULL_SBS,
        .width_metres = 2.4f, .distance_metres = 2.0f, .arc_degrees = 70.0f};
    for (int angle = -2; angle <= 2; angle++) {
        layout.convergence_degrees = (float)angle;
        for (int swapped = 0; swapped < 2; swapped++) {
            layout.swap_eyes = swapped;
            struct mm_movie_layers layers;
            assert(mm_movie_layers(&layers, space, chain, &layout, false));
            XrCompositionLayerQuad caption;
            assert(mm_subtitle_layer(&caption, space, subtitle_chain, 64, 32, swapped ? 0.5f : 5.0f));
            const XrCompositionLayerBaseHeader *frame[4];
            uint32_t layer_count = mm_frame_layers(&layers, NULL, &caption, true, frame);
            assert(layer_count == 3 && frame[2]->type == XR_TYPE_COMPOSITION_LAYER_QUAD);
            XrFrameState state = {.type = XR_TYPE_FRAME_STATE};
            XrFrameWaitInfo wait = {.type = XR_TYPE_FRAME_WAIT_INFO};
            XrFrameBeginInfo begin = {.type = XR_TYPE_FRAME_BEGIN_INFO};
            assert(xrWaitFrame(session, &wait, &state) == XR_SUCCESS && state.shouldRender);
            assert(xrBeginFrame(session, &begin) == XR_SUCCESS);
            XrFrameEndInfo end = {.type = XR_TYPE_FRAME_END_INFO, .displayTime = state.predictedDisplayTime,
                .environmentBlendMode = XR_ENVIRONMENT_BLEND_MODE_OPAQUE, .layerCount = layer_count, .layers = frame};
            assert(xrEndFrame(session, &end) == XR_SUCCESS);
        }
    }
    puts("Submitted red/blue stereo quads at five convergence angles with a separate transparent subtitle plane at 0.5 and 5 metres");
    assert(xrDestroySwapchain(subtitle_chain) == XR_SUCCESS);
    assert(xrDestroySpace(space) == XR_SUCCESS);
    assert(xrDestroySwapchain(chain) == XR_SUCCESS);
}
