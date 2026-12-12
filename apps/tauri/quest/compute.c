#include "compute.h"
#include <stdlib.h>
#include <string.h>

VkResult mm_read_compute_device(VkInstance instance, VkPhysicalDevice gpu, struct mm_compute_device *out)
{
    *out = (struct mm_compute_device){.compute_family = -1, .general_compute_family = -1};
    vkGetPhysicalDeviceProperties(gpu, &out->properties);
    uint32_t count = 0;
    vkGetPhysicalDeviceQueueFamilyProperties(gpu, &count, NULL);
    VkQueueFamilyProperties *queues = calloc(count, sizeof(*queues));
    if (!queues) return VK_ERROR_OUT_OF_HOST_MEMORY;
    vkGetPhysicalDeviceQueueFamilyProperties(gpu, &count, queues);
    for (uint32_t i = 0; i < count; i++) {
        VkQueueFlags flags = queues[i].queueFlags;
        if (!queues[i].queueCount || !(flags & VK_QUEUE_COMPUTE_BIT)) continue;
        if (out->general_compute_family < 0) out->general_compute_family = (int)i;
        if (!(flags & VK_QUEUE_GRAPHICS_BIT)) {
            out->compute_family = (int)i;
            break;
        }
    }
    free(queues);
    VkResult result = vkEnumerateDeviceExtensionProperties(gpu, NULL, &count, NULL);
    if (result != VK_SUCCESS) return result;
    bool float16 = out->properties.apiVersion >= VK_API_VERSION_1_2;
    if (count) {
        VkExtensionProperties *extensions = calloc(count, sizeof(*extensions));
        if (!extensions) return VK_ERROR_OUT_OF_HOST_MEMORY;
        result = vkEnumerateDeviceExtensionProperties(gpu, NULL, &count, extensions);
        for (uint32_t i = 0; result == VK_SUCCESS && i < count; i++) {
            const char *name = extensions[i].extensionName;
            if (!strcmp(name, VK_KHR_SHADER_FLOAT16_INT8_EXTENSION_NAME)) float16 = true;
            if (!strcmp(name, "VK_ANDROID_external_memory_android_hardware_buffer")) out->android_buffer = true;
            if (!strcmp(name, VK_EXT_QUEUE_FAMILY_FOREIGN_EXTENSION_NAME)) out->foreign_queue = true;
            if (!strcmp(name, VK_KHR_SWAPCHAIN_EXTENSION_NAME)) out->swapchain = true;
        }
        free(extensions);
        if (result != VK_SUCCESS) return result;
    }
    if (out->properties.apiVersion < VK_API_VERSION_1_1) return VK_SUCCESS;
    PFN_vkGetPhysicalDeviceFeatures2 features2 = (PFN_vkGetPhysicalDeviceFeatures2)vkGetInstanceProcAddr(instance, "vkGetPhysicalDeviceFeatures2");
    if (!features2) return VK_ERROR_FEATURE_NOT_PRESENT;
    VkPhysicalDeviceShaderFloat16Int8Features arithmetic = {.sType = VK_STRUCTURE_TYPE_PHYSICAL_DEVICE_SHADER_FLOAT16_INT8_FEATURES};
    VkPhysicalDeviceSamplerYcbcrConversionFeatures ycbcr = {.sType = VK_STRUCTURE_TYPE_PHYSICAL_DEVICE_SAMPLER_YCBCR_CONVERSION_FEATURES,
        .pNext = float16 ? &arithmetic : NULL};
    VkPhysicalDevice16BitStorageFeatures storage = {.sType = VK_STRUCTURE_TYPE_PHYSICAL_DEVICE_16BIT_STORAGE_FEATURES, .pNext = &ycbcr};
    VkPhysicalDeviceFeatures2 features = {.sType = VK_STRUCTURE_TYPE_PHYSICAL_DEVICE_FEATURES_2, .pNext = &storage};
    features2(gpu, &features);
    out->arithmetic16 = arithmetic.shaderFloat16;
    out->storage16 = storage.storageBuffer16BitAccess;
    out->ycbcr = ycbcr.samplerYcbcrConversion;
    return VK_SUCCESS;
}

VkResult mm_open_compute_gpu(VkInstance *instance, VkPhysicalDevice *gpu)
{
    VkApplicationInfo app = {.sType = VK_STRUCTURE_TYPE_APPLICATION_INFO, .pApplicationName = "MediaManager", .apiVersion = VK_API_VERSION_1_1};
    VkInstanceCreateInfo create = {.sType = VK_STRUCTURE_TYPE_INSTANCE_CREATE_INFO, .pApplicationInfo = &app};
    VkResult result = vkCreateInstance(&create, NULL, instance);
    if (result != VK_SUCCESS) return result;
    uint32_t count = 0;
    result = vkEnumeratePhysicalDevices(*instance, &count, NULL);
    if (result == VK_SUCCESS && !count) result = VK_ERROR_INITIALIZATION_FAILED;
    if (result == VK_SUCCESS) {
        VkPhysicalDevice *devices = calloc(count, sizeof(*devices));
        if (!devices) result = VK_ERROR_OUT_OF_HOST_MEMORY;
        else {
            result = vkEnumeratePhysicalDevices(*instance, &count, devices);
            if (result == VK_SUCCESS) {
                uint32_t selected = 0;
                for (uint32_t i = 0; i < count; i++) {
                    VkPhysicalDeviceProperties props;
                    vkGetPhysicalDeviceProperties(devices[i], &props);
                    if (props.deviceType == VK_PHYSICAL_DEVICE_TYPE_INTEGRATED_GPU || props.deviceType == VK_PHYSICAL_DEVICE_TYPE_DISCRETE_GPU) {
                        selected = i;
                        break;
                    }
                }
                *gpu = devices[selected];
            }
            free(devices);
        }
    }
    if (result != VK_SUCCESS) {
        vkDestroyInstance(*instance, NULL);
        *instance = VK_NULL_HANDLE;
    }
    return result;
}
