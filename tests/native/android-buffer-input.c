#include "rgb-input.h"
#include <android/hardware_buffer.h>
#include <android/hardware_buffer_jni.h>
#include <android/log.h>

enum { width = 512, height = 288, plane = width * height, samples = 3 * 5 * 3 };
static const uint32_t shader[] = {
#include "fixture-rgb.inc"
};

// Only the fixture maps the destination tensor. The opaque source belongs to ImageReader.
JNIEXPORT jfloatArray JNICALL Java_dev_mediamanager_playback_ProjectionActivity_sampleTensor(
    JNIEnv *env, jclass type, jobject java_buffer, jint dataspace)
{
    (void)type;
    VkInstance instance = VK_NULL_HANDLE;
    VkPhysicalDevice gpu;
    VkDevice device = VK_NULL_HANDLE;
    VkBuffer tensor = VK_NULL_HANDLE;
    VkDeviceMemory memory = VK_NULL_HANDLE;
    VkCommandPool pool = VK_NULL_HANDLE;
    struct mm_sampled_buffer sampled = {0};
    struct mm_rgb_input input = {0};
    struct mm_rgb_context context = {0};
    VkResult result;
    const char *operation = NULL;
    jfloatArray output = NULL;
#define CHECK(call) do { result = (call); if (result != VK_SUCCESS) { operation = #call; goto done; } } while (0)
    CHECK(mm_open_compute_gpu(&instance, &gpu));
    struct mm_compute_device info;
    CHECK(mm_read_compute_device(instance, gpu, &info));
    int family = info.compute_family >= 0 ? info.compute_family : info.general_compute_family;
    VkBool32 conversion;
    CHECK(mm_create_buffer_device(instance, gpu, family, &device, &conversion));
    AHardwareBuffer *source = AHardwareBuffer_fromHardwareBuffer(env, java_buffer);
    AHardwareBuffer_Desc desc;
    AHardwareBuffer_describe(source, &desc);
    struct mm_buffer_import report;
    CHECK(mm_import_sampled_buffer(instance, gpu, device, conversion, source, desc.width, desc.height, dataspace, &sampled, &report));
    VkBufferCreateInfo buffer = {.sType = VK_STRUCTURE_TYPE_BUFFER_CREATE_INFO, .size = 3 * plane * sizeof(float),
        .usage = VK_BUFFER_USAGE_STORAGE_BUFFER_BIT, .sharingMode = VK_SHARING_MODE_EXCLUSIVE};
    CHECK(vkCreateBuffer(device, &buffer, NULL, &tensor));
    VkMemoryRequirements requirements;
    vkGetBufferMemoryRequirements(device, tensor, &requirements);
    VkPhysicalDeviceMemoryProperties types;
    vkGetPhysicalDeviceMemoryProperties(gpu, &types);
    uint32_t index = 0;
    while (index < types.memoryTypeCount && (!(requirements.memoryTypeBits & (1u << index)) ||
           !(types.memoryTypes[index].propertyFlags & VK_MEMORY_PROPERTY_HOST_VISIBLE_BIT))) index++;
    if (index == types.memoryTypeCount) { operation = "No host-visible memory for the observation"; goto done; }
    VkMemoryAllocateInfo allocation = {.sType = VK_STRUCTURE_TYPE_MEMORY_ALLOCATE_INFO,
        .allocationSize = requirements.size, .memoryTypeIndex = index};
    CHECK(vkAllocateMemory(device, &allocation, NULL, &memory));
    CHECK(vkBindBufferMemory(device, tensor, memory, 0));
    VkDescriptorBufferInfo target = {.buffer = tensor, .range = buffer.size};
    CHECK(mm_create_rgb_context(device, shader, sizeof(shader), &context));
    CHECK(mm_create_rgb_input_ex(device, &context, &sampled, target, width, height, NULL, 0, 0, MM_RGB_TRANSFER_SDR, &input));
    VkCommandPoolCreateInfo pool_info = {.sType = VK_STRUCTURE_TYPE_COMMAND_POOL_CREATE_INFO, .queueFamilyIndex = (uint32_t)family};
    CHECK(vkCreateCommandPool(device, &pool_info, NULL, &pool));
    VkCommandBufferAllocateInfo commands = {.sType = VK_STRUCTURE_TYPE_COMMAND_BUFFER_ALLOCATE_INFO, .commandPool = pool,
        .level = VK_COMMAND_BUFFER_LEVEL_PRIMARY, .commandBufferCount = 1};
    VkCommandBuffer command;
    CHECK(vkAllocateCommandBuffers(device, &commands, &command));
    VkCommandBufferBeginInfo begin = {.sType = VK_STRUCTURE_TYPE_COMMAND_BUFFER_BEGIN_INFO, .flags = VK_COMMAND_BUFFER_USAGE_ONE_TIME_SUBMIT_BIT};
    CHECK(vkBeginCommandBuffer(command, &begin));
    mm_record_rgb_input(command, (uint32_t)family, sampled.image, &input);
    VkMemoryBarrier read = {.sType = VK_STRUCTURE_TYPE_MEMORY_BARRIER, .srcAccessMask = VK_ACCESS_SHADER_WRITE_BIT, .dstAccessMask = VK_ACCESS_HOST_READ_BIT};
    vkCmdPipelineBarrier(command, VK_PIPELINE_STAGE_COMPUTE_SHADER_BIT, VK_PIPELINE_STAGE_HOST_BIT, 0, 1, &read, 0, NULL, 0, NULL);
    CHECK(vkEndCommandBuffer(command));
    VkQueue queue;
    vkGetDeviceQueue(device, (uint32_t)family, 0, &queue);
    VkSubmitInfo submit = {.sType = VK_STRUCTURE_TYPE_SUBMIT_INFO, .commandBufferCount = 1, .pCommandBuffers = &command};
    CHECK(vkQueueSubmit(queue, 1, &submit, VK_NULL_HANDLE));
    CHECK(vkQueueWaitIdle(queue));
    void *mapped;
    CHECK(vkMapMemory(device, memory, 0, VK_WHOLE_SIZE, 0, &mapped));
    if (!(types.memoryTypes[index].propertyFlags & VK_MEMORY_PROPERTY_HOST_COHERENT_BIT)) {
        VkMappedMemoryRange range = {.sType = VK_STRUCTURE_TYPE_MAPPED_MEMORY_RANGE, .memory = memory, .size = VK_WHOLE_SIZE};
        result = vkInvalidateMappedMemoryRanges(device, 1, &range);
    }
    if (result == VK_SUCCESS) {
        const float *rgb = mapped;
        jfloat observed[samples];
        int next = 0;
        for (int row = 1; row < 6; row += 2)
            for (int stripe = 1; stripe < 10; stripe += 2)
                for (int channel = 0; channel < 3; channel++)
                    observed[next++] = rgb[channel * plane + (height * row / 6) * width + width * stripe / 10];
        output = (*env)->NewFloatArray(env, samples);
        if (output) (*env)->SetFloatArrayRegion(env, output, 0, samples, observed);
    } else operation = "Invalidate observed tensor";
    vkUnmapMemory(device, memory);
done:
    if (operation) __android_log_print(ANDROID_LOG_ERROR, "MMProjection", "%s (%d)", operation, (int)result);
    if (device) {
        vkDestroyCommandPool(device, pool, NULL);
        mm_destroy_rgb_input(device, &input);
        mm_destroy_rgb_context(device, &context);
        vkDestroyBuffer(device, tensor, NULL);
        vkFreeMemory(device, memory, NULL);
        mm_release_sampled_buffer(device, &sampled);
        vkDestroyDevice(device, NULL);
    }
    if (instance) vkDestroyInstance(instance, NULL);
    return output;
}
