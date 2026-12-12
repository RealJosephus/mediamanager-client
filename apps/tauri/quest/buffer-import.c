#include "buffer-import.h"
#include <android/data_space.h>

void mm_release_sampled_buffer(VkDevice device, struct mm_sampled_buffer *sampled)
{
    if (sampled->image) vkDestroyImage(device, sampled->image, NULL);
    if (sampled->memory) vkFreeMemory(device, sampled->memory, NULL);
    *sampled = (struct mm_sampled_buffer){0};
}

void mm_destroy_buffer_sampler(VkDevice device, struct mm_buffer_sampler *sampled)
{
    if (sampled->layout) vkDestroyDescriptorSetLayout(device, sampled->layout, NULL);
    if (sampled->sampler) vkDestroySampler(device, sampled->sampler, NULL);
    if (sampled->conversion) {
        PFN_vkDestroySamplerYcbcrConversion destroy = (PFN_vkDestroySamplerYcbcrConversion)
            vkGetDeviceProcAddr(device, "vkDestroySamplerYcbcrConversion");
        destroy(device, sampled->conversion, NULL);
    }
    *sampled = (struct mm_buffer_sampler){0};
}

int32_t mm_decoder_dataspace(int32_t space, int32_t standard, int32_t range)
{
    // ImageReader may return these original Android HAL values even on current devices.
    switch (space) {
    case 0x101: space = ADATASPACE_JFIF; break;
    case 0x102: space = ADATASPACE_BT601_625; break;
    case 0x103: space = ADATASPACE_BT601_525; break;
    case 0x104: space = ADATASPACE_BT709; break;
    }
    if (!(space & ADATASPACE_STANDARD_MASK)) {
        switch (standard) {
        case 1: space |= ADATASPACE_STANDARD_BT709; break;
        case 2: space |= ADATASPACE_STANDARD_BT601_625; break;
        case 4: space |= ADATASPACE_STANDARD_BT601_525; break;
        case 6: space |= ADATASPACE_STANDARD_BT2020; break;
        }
    }
    if (!(space & ADATASPACE_RANGE_MASK)) {
        if (range == 1) space |= ADATASPACE_RANGE_FULL;
        if (range == 2) space |= ADATASPACE_RANGE_LIMITED;
    }
    return space;
}

static void apply_decoder_dataspace(int32_t space, VkSamplerYcbcrConversionCreateInfo *conversion)
{
    // Never apply a YCbCr matrix/range to an explicit RGB hardware buffer (e.g. ADATASPACE_SRGB carries BT.709 primaries).
    if (conversion->ycbcrModel == VK_SAMPLER_YCBCR_MODEL_CONVERSION_RGB_IDENTITY) return;
    space = mm_decoder_dataspace(space, 0, 0);
    switch (space & ADATASPACE_STANDARD_MASK) {
    case ADATASPACE_STANDARD_BT709: conversion->ycbcrModel = VK_SAMPLER_YCBCR_MODEL_CONVERSION_YCBCR_709; break;
    case ADATASPACE_STANDARD_BT601_625:
    case ADATASPACE_STANDARD_BT601_525: conversion->ycbcrModel = VK_SAMPLER_YCBCR_MODEL_CONVERSION_YCBCR_601; break;
    case ADATASPACE_STANDARD_BT2020: conversion->ycbcrModel = VK_SAMPLER_YCBCR_MODEL_CONVERSION_YCBCR_2020; break;
    }
    switch (space & ADATASPACE_RANGE_MASK) {
    case ADATASPACE_RANGE_FULL: conversion->ycbcrRange = VK_SAMPLER_YCBCR_RANGE_ITU_FULL; break;
    case ADATASPACE_RANGE_LIMITED: conversion->ycbcrRange = VK_SAMPLER_YCBCR_RANGE_ITU_NARROW; break;
    }
}

static VkResult describe_sampler(VkDevice device, bool enabled, int32_t dataspace,
                                 const VkAndroidHardwareBufferFormatPropertiesANDROID *format, VkFormatFeatureFlags features,
                                 struct mm_sampling_format *sampling, struct mm_buffer_import *report)
{
    const VkFormatFeatureFlags chroma_locations = VK_FORMAT_FEATURE_MIDPOINT_CHROMA_SAMPLES_BIT | VK_FORMAT_FEATURE_COSITED_CHROMA_SAMPLES_BIT;
    report->ycbcr = sampling->ycbcr = format->format == VK_FORMAT_UNDEFINED || (features & chroma_locations) != 0;
    bool linear = (features & VK_FORMAT_FEATURE_SAMPLED_IMAGE_FILTER_LINEAR_BIT) != 0;
    if (sampling->ycbcr) {
        if (!enabled || !vkGetDeviceProcAddr(device, "vkCreateSamplerYcbcrConversion") ||
            !vkGetDeviceProcAddr(device, "vkDestroySamplerYcbcrConversion")) return VK_ERROR_FEATURE_NOT_PRESENT;
        linear = linear && (features & VK_FORMAT_FEATURE_SAMPLED_IMAGE_YCBCR_CONVERSION_LINEAR_FILTER_BIT);
    }
    sampling->external_format = format->format == VK_FORMAT_UNDEFINED ? format->externalFormat : 0;
    sampling->info = (VkSamplerYcbcrConversionCreateInfo){
        .sType = VK_STRUCTURE_TYPE_SAMPLER_YCBCR_CONVERSION_CREATE_INFO, .format = format->format,
        .ycbcrModel = format->suggestedYcbcrModel, .ycbcrRange = format->suggestedYcbcrRange,
        .components = format->samplerYcbcrConversionComponents,
        .xChromaOffset = format->suggestedXChromaOffset, .yChromaOffset = format->suggestedYChromaOffset,
        .chromaFilter = linear ? VK_FILTER_LINEAR : VK_FILTER_NEAREST};
    if (sampling->ycbcr) apply_decoder_dataspace(dataspace, &sampling->info);
    return VK_SUCCESS;
}

// Compare the effective sampling parameters, independent of the frame's allocation,
// visible crop, padding, and the lifetime of the driver's extension structures.
bool mm_same_sampling_format(const struct mm_sampling_format *a, const struct mm_sampling_format *b)
{
    const VkSamplerYcbcrConversionCreateInfo *x = &a->info, *y = &b->info;
    if (a->external_format != b->external_format || a->sampler_descriptors != b->sampler_descriptors ||
        a->ycbcr != b->ycbcr || x->format != y->format || x->chromaFilter != y->chromaFilter)
        return false;
    return !a->ycbcr || (x->ycbcrModel == y->ycbcrModel && x->ycbcrRange == y->ycbcrRange &&
        x->xChromaOffset == y->xChromaOffset && x->yChromaOffset == y->yChromaOffset &&
        x->components.r == y->components.r && x->components.g == y->components.g &&
        x->components.b == y->components.b && x->components.a == y->components.a);
}

VkResult mm_create_buffer_view(VkDevice device, const struct mm_sampled_buffer *sampled,
                               const struct mm_buffer_sampler *sampler, VkImageView *target)
{
    VkSamplerYcbcrConversionInfo conversion = {.sType = VK_STRUCTURE_TYPE_SAMPLER_YCBCR_CONVERSION_INFO,
        .conversion = sampler->conversion};
    VkImageViewCreateInfo view = {.sType = VK_STRUCTURE_TYPE_IMAGE_VIEW_CREATE_INFO,
        .pNext = sampler->conversion ? &conversion : NULL, .image = sampled->image,
        .viewType = VK_IMAGE_VIEW_TYPE_2D, .format = sampled->format.info.format,
        .subresourceRange = {.aspectMask = VK_IMAGE_ASPECT_COLOR_BIT, .levelCount = 1, .layerCount = 1}};
    return vkCreateImageView(device, &view, NULL, target);
}

VkResult mm_create_buffer_sampler(VkDevice device, const struct mm_sampling_format *format, struct mm_buffer_sampler *state)
{
    *state = (struct mm_buffer_sampler){.format = *format};
    VkSamplerYcbcrConversionInfo conversion = {.sType = VK_STRUCTURE_TYPE_SAMPLER_YCBCR_CONVERSION_INFO};
    if (format->ycbcr) {
        PFN_vkCreateSamplerYcbcrConversion create = (PFN_vkCreateSamplerYcbcrConversion)
            vkGetDeviceProcAddr(device, "vkCreateSamplerYcbcrConversion");
        VkExternalFormatANDROID opaque = {.sType = VK_STRUCTURE_TYPE_EXTERNAL_FORMAT_ANDROID, .externalFormat = format->external_format};
        VkSamplerYcbcrConversionCreateInfo info = format->info;
        if (format->external_format) info.pNext = &opaque;
        VkSamplerYcbcrConversion handle;
        VkResult created = create(device, &info, NULL, &handle);
        if (created != VK_SUCCESS) return created;
        conversion.conversion = state->conversion = handle;
    }
    const VkSamplerYcbcrConversionInfo *linked = state->conversion ? &conversion : NULL;
    VkFilter filter = format->info.chromaFilter;
    VkSamplerCreateInfo sampler = {.sType = VK_STRUCTURE_TYPE_SAMPLER_CREATE_INFO, .pNext = linked,
        .magFilter = filter, .minFilter = filter, .mipmapMode = VK_SAMPLER_MIPMAP_MODE_NEAREST,
        .addressModeU = VK_SAMPLER_ADDRESS_MODE_CLAMP_TO_EDGE, .addressModeV = VK_SAMPLER_ADDRESS_MODE_CLAMP_TO_EDGE,
        .addressModeW = VK_SAMPLER_ADDRESS_MODE_CLAMP_TO_EDGE};
    VkSampler sampler_handle;
    VkResult result = vkCreateSampler(device, &sampler, NULL, &sampler_handle);
    if (result != VK_SUCCESS) goto fail;
    state->sampler = sampler_handle;
    VkDescriptorSetLayoutBinding bindings[] = {
        {.binding = 0, .descriptorType = VK_DESCRIPTOR_TYPE_COMBINED_IMAGE_SAMPLER,
         .descriptorCount = 1, .stageFlags = VK_SHADER_STAGE_COMPUTE_BIT, .pImmutableSamplers = &state->sampler},
        {.binding = 1, .descriptorType = VK_DESCRIPTOR_TYPE_STORAGE_BUFFER, .descriptorCount = 1, .stageFlags = VK_SHADER_STAGE_COMPUTE_BIT}};
    VkDescriptorSetLayoutCreateInfo layout = {.sType = VK_STRUCTURE_TYPE_DESCRIPTOR_SET_LAYOUT_CREATE_INFO,
        .bindingCount = 2, .pBindings = bindings};
    VkDescriptorSetLayout layout_handle;
    result = vkCreateDescriptorSetLayout(device, &layout, NULL, &layout_handle);
    if (result != VK_SUCCESS) goto fail;
    state->layout = layout_handle;
    return VK_SUCCESS;
fail:
    mm_destroy_buffer_sampler(device, state);
    return result;
}

VkResult mm_import_sampled_buffer(VkInstance instance, VkPhysicalDevice gpu, VkDevice device, bool ycbcr_enabled,
                                  struct AHardwareBuffer *buffer, uint32_t width, uint32_t height, int32_t dataspace,
                                  struct mm_sampled_buffer *sampled, struct mm_buffer_import *report)
{
    *sampled = (struct mm_sampled_buffer){0};
    *report = (struct mm_buffer_import){.operation = "validate Android buffer"};
    if (!buffer || !width || !height) return VK_ERROR_INVALID_EXTERNAL_HANDLE;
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
    VkFormatFeatureFlags sampling_features = android_format.formatFeatures;
    if (report->format != VK_FORMAT_UNDEFINED) {
        // Android reports the opaque format's flags even when the image uses an equivalent Vulkan format.
        VkFormatProperties format_properties;
        vkGetPhysicalDeviceFormatProperties(gpu, report->format, &format_properties);
        sampling_features = format_properties.optimalTilingFeatures;
        PFN_vkGetPhysicalDeviceImageFormatProperties2 check_format = (PFN_vkGetPhysicalDeviceImageFormatProperties2)
            vkGetInstanceProcAddr(instance, "vkGetPhysicalDeviceImageFormatProperties2");
        if (!check_format) return VK_ERROR_FEATURE_NOT_PRESENT;
        VkPhysicalDeviceExternalImageFormatInfo external = {.sType = VK_STRUCTURE_TYPE_PHYSICAL_DEVICE_EXTERNAL_IMAGE_FORMAT_INFO, .handleType = handle_type};
        VkPhysicalDeviceImageFormatInfo2 input = {.sType = VK_STRUCTURE_TYPE_PHYSICAL_DEVICE_IMAGE_FORMAT_INFO_2, .pNext = &external,
            .format = report->format, .type = VK_IMAGE_TYPE_2D, .tiling = VK_IMAGE_TILING_OPTIMAL, .usage = VK_IMAGE_USAGE_SAMPLED_BIT};
        VkSamplerYcbcrConversionImageFormatProperties descriptors = {.sType = VK_STRUCTURE_TYPE_SAMPLER_YCBCR_CONVERSION_IMAGE_FORMAT_PROPERTIES};
        VkExternalImageFormatProperties support = {.sType = VK_STRUCTURE_TYPE_EXTERNAL_IMAGE_FORMAT_PROPERTIES, .pNext = &descriptors};
        VkImageFormatProperties2 output = {.sType = VK_STRUCTURE_TYPE_IMAGE_FORMAT_PROPERTIES_2, .pNext = &support};
        result = check_format(gpu, &input, &output);
        if (result != VK_SUCCESS) return result;
        if (!(support.externalMemoryProperties.externalMemoryFeatures & VK_EXTERNAL_MEMORY_FEATURE_IMPORTABLE_BIT)) return VK_ERROR_FORMAT_NOT_SUPPORTED;
        sampled->format.sampler_descriptors = descriptors.combinedImageSamplerDescriptorCount ? descriptors.combinedImageSamplerDescriptorCount : 1;
    } else if (!android_format.externalFormat || !(android_format.formatFeatures & VK_FORMAT_FEATURE_SAMPLED_IMAGE_BIT)) {
        return VK_ERROR_FORMAT_NOT_SUPPORTED;
    } else {
        PFN_vkGetPhysicalDeviceProperties2 get_properties = (PFN_vkGetPhysicalDeviceProperties2)
            vkGetInstanceProcAddr(instance, "vkGetPhysicalDeviceProperties2");
        if (!get_properties) return VK_ERROR_FEATURE_NOT_PRESENT;
        VkPhysicalDeviceMaintenance6PropertiesKHR maintenance = {.sType = VK_STRUCTURE_TYPE_PHYSICAL_DEVICE_MAINTENANCE_6_PROPERTIES_KHR};
        VkPhysicalDeviceProperties2 info = {.sType = VK_STRUCTURE_TYPE_PHYSICAL_DEVICE_PROPERTIES_2, .pNext = &maintenance};
        get_properties(gpu, &info);
        // Drivers predating maintenance6 have no per-format descriptor query for opaque images.
        // Cap the fallback well above multi-planar YCbCr (<= 3 planes) to avoid huge descriptor pool allocations.
        uint32_t fallback = info.properties.limits.maxPerStageDescriptorSamplers;
        if (fallback == 0) fallback = 1;
        if (fallback > 16) fallback = 16;
        sampled->format.sampler_descriptors = maintenance.maxCombinedImageSamplerDescriptorCount ?
            maintenance.maxCombinedImageSamplerDescriptorCount : fallback;
    }
    report->operation = "check sampled buffer conversion";
    result = describe_sampler(device, ycbcr_enabled, dataspace, &android_format, sampling_features, &sampled->format, report);
    if (result != VK_SUCCESS) return result;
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
    report->operation = "create sampled image";
    VkImage image;
    result = vkCreateImage(device, &image_info, NULL, &image);
    if (result != VK_SUCCESS) return result;
    sampled->image = image;
    VkMemoryDedicatedAllocateInfo dedicated = {.sType = VK_STRUCTURE_TYPE_MEMORY_DEDICATED_ALLOCATE_INFO, .image = sampled->image};
    VkImportAndroidHardwareBufferInfoANDROID imported = {.sType = VK_STRUCTURE_TYPE_IMPORT_ANDROID_HARDWARE_BUFFER_INFO_ANDROID,
        .pNext = &dedicated, .buffer = buffer};
    VkMemoryAllocateInfo allocation = {.sType = VK_STRUCTURE_TYPE_MEMORY_ALLOCATE_INFO, .pNext = &imported,
        .allocationSize = properties.allocationSize, .memoryTypeIndex = (uint32_t)__builtin_ctz(properties.memoryTypeBits)};
    report->operation = "import dedicated memory";
    VkDeviceMemory memory;
    result = vkAllocateMemory(device, &allocation, NULL, &memory);
    if (result == VK_SUCCESS) {
        sampled->memory = memory;
        report->operation = "bind sampled image";
        result = vkBindImageMemory(device, sampled->image, sampled->memory, 0);
    }
    if (result != VK_SUCCESS) mm_release_sampled_buffer(device, sampled);
    return result;
}

VkResult mm_create_buffer_device(VkInstance instance, VkPhysicalDevice gpu, int family, VkDevice *device, VkBool32 *conversion)
{
    if (family < 0) return VK_ERROR_FEATURE_NOT_PRESENT;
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
    *conversion = ycbcr.samplerYcbcrConversion;
    return vkCreateDevice(gpu, &create, NULL, device);
}

VkResult mm_check_buffer_import(VkInstance instance, VkPhysicalDevice gpu, int family,
                                struct AHardwareBuffer *buffer, uint32_t width, uint32_t height, struct mm_buffer_import *report)
{
    *report = (struct mm_buffer_import){.operation = "create import device"};
    VkDevice device;
    VkBool32 conversion;
    VkResult result = mm_create_buffer_device(instance, gpu, family, &device, &conversion);
    if (result != VK_SUCCESS) return result;
    struct mm_sampled_buffer sampled;
    result = mm_import_sampled_buffer(instance, gpu, device, conversion, buffer, width, height, ADATASPACE_UNKNOWN, &sampled, report);
    if (result == VK_SUCCESS) {
        struct mm_buffer_sampler sampler;
        report->operation = "create compute sampler layout";
        result = mm_create_buffer_sampler(device, &sampled.format, &sampler);
        if (result == VK_SUCCESS) {
            report->operation = "create sampled image view";
            VkImageView view;
            result = mm_create_buffer_view(device, &sampled, &sampler, &view);
            if (result == VK_SUCCESS) vkDestroyImageView(device, view, NULL);
            mm_destroy_buffer_sampler(device, &sampler);
        }
        mm_release_sampled_buffer(device, &sampled);
    }
    vkDestroyDevice(device, NULL);
    return result;
}
