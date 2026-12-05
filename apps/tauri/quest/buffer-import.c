#include "buffer-import.h"

// Bind a sampled Android image without mapping its pixels or submitting work against the producer's fence.
static VkResult bind_image(VkInstance instance, VkPhysicalDevice gpu, VkDevice device,
                           struct AHardwareBuffer *buffer, uint32_t width, uint32_t height, struct mm_buffer_import *report)
{
    report->operation = "query Android buffer properties";
    PFN_vkGetAndroidHardwareBufferPropertiesANDROID query = (PFN_vkGetAndroidHardwareBufferPropertiesANDROID)
        vkGetDeviceProcAddr(device, "vkGetAndroidHardwareBufferPropertiesANDROID");
    if (!query) return VK_ERROR_EXTENSION_NOT_PRESENT;
    VkAndroidHardwareBufferFormatPropertiesANDROID android_format = {.sType = VK_STRUCTURE_TYPE_ANDROID_HARDWARE_BUFFER_FORMAT_PROPERTIES_ANDROID};
    VkAndroidHardwareBufferPropertiesANDROID properties = {.sType = VK_STRUCTURE_TYPE_ANDROID_HARDWARE_BUFFER_PROPERTIES_ANDROID, .pNext = &android_format};
    VkResult result = query(device, buffer, &properties);
    if (result != VK_SUCCESS) return result;
    report->format = android_format.format;
    report->external_format = android_format.externalFormat;
    report->allocation_size = properties.allocationSize;
    report->memory_types = properties.memoryTypeBits;
    report->operation = "check sampled image format";
    const VkExternalMemoryHandleTypeFlagBits handle_type = VK_EXTERNAL_MEMORY_HANDLE_TYPE_ANDROID_HARDWARE_BUFFER_BIT_ANDROID;
    if (report->format != VK_FORMAT_UNDEFINED) {
        PFN_vkGetPhysicalDeviceImageFormatProperties2 check_format = (PFN_vkGetPhysicalDeviceImageFormatProperties2)
            vkGetInstanceProcAddr(instance, "vkGetPhysicalDeviceImageFormatProperties2");
        if (!check_format) return VK_ERROR_FEATURE_NOT_PRESENT;
        VkPhysicalDeviceExternalImageFormatInfo external = {.sType = VK_STRUCTURE_TYPE_PHYSICAL_DEVICE_EXTERNAL_IMAGE_FORMAT_INFO, .handleType = handle_type};
        VkPhysicalDeviceImageFormatInfo2 input = {.sType = VK_STRUCTURE_TYPE_PHYSICAL_DEVICE_IMAGE_FORMAT_INFO_2, .pNext = &external,
            .format = report->format, .type = VK_IMAGE_TYPE_2D, .tiling = VK_IMAGE_TILING_OPTIMAL, .usage = VK_IMAGE_USAGE_SAMPLED_BIT};
        VkExternalImageFormatProperties support = {.sType = VK_STRUCTURE_TYPE_EXTERNAL_IMAGE_FORMAT_PROPERTIES};
        VkImageFormatProperties2 output = {.sType = VK_STRUCTURE_TYPE_IMAGE_FORMAT_PROPERTIES_2, .pNext = &support};
        result = check_format(gpu, &input, &output);
        if (result != VK_SUCCESS) return result;
        if (!(support.externalMemoryProperties.externalMemoryFeatures & VK_EXTERNAL_MEMORY_FEATURE_IMPORTABLE_BIT)) return VK_ERROR_FORMAT_NOT_SUPPORTED;
    } else if (!android_format.externalFormat || !(android_format.formatFeatures & VK_FORMAT_FEATURE_SAMPLED_IMAGE_BIT)) {
        return VK_ERROR_FORMAT_NOT_SUPPORTED;
    }
    report->operation = "select external memory";
    // An AHardwareBuffer import must use the exact allocation size reported by the driver, including zero.
    if (!properties.memoryTypeBits) return VK_ERROR_INVALID_EXTERNAL_HANDLE;
    VkExternalFormatANDROID opaque = {.sType = VK_STRUCTURE_TYPE_EXTERNAL_FORMAT_ANDROID, .externalFormat = android_format.externalFormat};
    VkExternalMemoryImageCreateInfo external = {.sType = VK_STRUCTURE_TYPE_EXTERNAL_MEMORY_IMAGE_CREATE_INFO,
        .pNext = report->format == VK_FORMAT_UNDEFINED ? &opaque : NULL, .handleTypes = handle_type};
    VkImageCreateInfo image_info = {.sType = VK_STRUCTURE_TYPE_IMAGE_CREATE_INFO, .pNext = &external, .imageType = VK_IMAGE_TYPE_2D,
        .format = report->format, .extent = {width, height, 1}, .mipLevels = 1, .arrayLayers = 1, .samples = VK_SAMPLE_COUNT_1_BIT,
        .tiling = VK_IMAGE_TILING_OPTIMAL, .usage = VK_IMAGE_USAGE_SAMPLED_BIT, .sharingMode = VK_SHARING_MODE_EXCLUSIVE,
        .initialLayout = VK_IMAGE_LAYOUT_UNDEFINED};
    VkImage image;
    report->operation = "create sampled image";
    result = vkCreateImage(device, &image_info, NULL, &image);
    if (result != VK_SUCCESS) return result;
    VkMemoryDedicatedAllocateInfo dedicated = {.sType = VK_STRUCTURE_TYPE_MEMORY_DEDICATED_ALLOCATE_INFO, .image = image};
    VkImportAndroidHardwareBufferInfoANDROID imported = {.sType = VK_STRUCTURE_TYPE_IMPORT_ANDROID_HARDWARE_BUFFER_INFO_ANDROID,
        .pNext = &dedicated, .buffer = buffer};
    VkMemoryAllocateInfo allocation = {.sType = VK_STRUCTURE_TYPE_MEMORY_ALLOCATE_INFO, .pNext = &imported,
        .allocationSize = properties.allocationSize, .memoryTypeIndex = (uint32_t)__builtin_ctz(properties.memoryTypeBits)};
    VkDeviceMemory memory = VK_NULL_HANDLE;
    report->operation = "import dedicated memory";
    result = vkAllocateMemory(device, &allocation, NULL, &memory);
    if (result == VK_SUCCESS) {
        report->operation = "bind sampled image";
        result = vkBindImageMemory(device, image, memory, 0);
    }
    vkDestroyImage(device, image, NULL);
    if (memory) vkFreeMemory(device, memory, NULL);
    return result;
}

VkResult mm_check_buffer_import(VkInstance instance, VkPhysicalDevice gpu, int family,
                                struct AHardwareBuffer *buffer, uint32_t width, uint32_t height, struct mm_buffer_import *report)
{
    *report = (struct mm_buffer_import){.operation = "select compute queue"};
    if (family < 0 || !buffer || !width || !height) return VK_ERROR_FEATURE_NOT_PRESENT;
    report->operation = "query device features";
    PFN_vkGetPhysicalDeviceFeatures2 get_features = (PFN_vkGetPhysicalDeviceFeatures2)
        vkGetInstanceProcAddr(instance, "vkGetPhysicalDeviceFeatures2");
    if (!get_features) return VK_ERROR_FEATURE_NOT_PRESENT;
    VkPhysicalDeviceSamplerYcbcrConversionFeatures ycbcr = {.sType = VK_STRUCTURE_TYPE_PHYSICAL_DEVICE_SAMPLER_YCBCR_CONVERSION_FEATURES};
    VkPhysicalDeviceFeatures2 features = {.sType = VK_STRUCTURE_TYPE_PHYSICAL_DEVICE_FEATURES_2, .pNext = &ycbcr};
    get_features(gpu, &features);
    const char *extensions[] = {VK_ANDROID_EXTERNAL_MEMORY_ANDROID_HARDWARE_BUFFER_EXTENSION_NAME, VK_EXT_QUEUE_FAMILY_FOREIGN_EXTENSION_NAME};
    float priority = 1;
    VkDeviceQueueCreateInfo queue = {.sType = VK_STRUCTURE_TYPE_DEVICE_QUEUE_CREATE_INFO, .queueFamilyIndex = (uint32_t)family,
        .queueCount = 1, .pQueuePriorities = &priority};
    VkDeviceCreateInfo create = {.sType = VK_STRUCTURE_TYPE_DEVICE_CREATE_INFO, .pNext = &ycbcr, .queueCreateInfoCount = 1,
        .pQueueCreateInfos = &queue, .enabledExtensionCount = 2, .ppEnabledExtensionNames = extensions};
    VkDevice device;
    report->operation = "create import device";
    VkResult result = vkCreateDevice(gpu, &create, NULL, &device);
    if (result != VK_SUCCESS) return result;
    result = bind_image(instance, gpu, device, buffer, width, height, report);
    vkDestroyDevice(device, NULL);
    return result;
}
