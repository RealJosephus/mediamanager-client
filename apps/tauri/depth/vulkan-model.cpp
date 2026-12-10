// SPDX-License-Identifier: GPL-3.0-or-later
#include "vulkan-model.h"
#include <gpu.h>
#include <layer.h>
#include <algorithm>
#include <cstring>

namespace spatial_depth {

VulkanModel::VulkanModel(const ncnn::VulkanDevice& device, int inputWidth, int inputHeight)
    : gpu(device), buffers(&device), staging(&device), modelWidth(inputWidth), modelHeight(inputHeight) {
    net.set_vulkan_device(&device);
    net.opt.use_vulkan_compute = true;
    net.opt.use_fp16_packed = device.info.support_fp16_packed();
    net.opt.use_fp16_storage = device.info.support_fp16_storage();
    net.opt.use_fp16_arithmetic = false;
    net.opt.blob_vkallocator = &buffers;
    net.opt.workspace_vkallocator = &buffers;
    net.opt.staging_vkallocator = &staging;
}

bool VulkanModel::load(const char* graph, const char* weights, const char* inputName, const char* outputName) {
    if (input >= 0 || modelWidth <= 0 || modelHeight <= 0 || !graph || !weights || !inputName || !outputName) return false;
    net.clear();
    if (net.load_param(graph) != 0 || net.input_names().size() != 1 || net.output_names().size() != 1 ||
        std::strcmp(net.input_names().front(), inputName) != 0 || std::strcmp(net.output_names().front(), outputName) != 0)
        return false;
    if (net.load_model(weights) != 0 || !net.opt.use_vulkan_compute ||
        !std::all_of(net.layers().begin(), net.layers().end(), [](const ncnn::Layer* layer) { return layer->support_vulkan; }))
        return false;
    input = net.input_indexes().front();
    output = net.output_indexes().front();
    return true;
}

bool VulkanModel::record(const ncnn::VkMat& rgb, ncnn::VkCompute& command, ncnn::VkMat& depth) const {
    if (input < 0 || rgb.empty() || !rgb.allocator || rgb.allocator->vkdev != &gpu || rgb.dims != 3 ||
        rgb.w != modelWidth || rgb.h != modelHeight || rgb.c != 3 || rgb.elempack != 1 || (rgb.elembits() != 16 && rgb.elembits() != 32))
        return false;
    // ncnn Vulkan shaders store even unpacked (elempack == 1) blobs as 16-bit floats whenever FP16 storage or packed FP16 is active.
    const bool half = (net.opt.use_fp16_storage && gpu.info.support_fp16_storage()) ||
                      (net.opt.use_fp16_packed && gpu.info.support_fp16_packed());
    ncnn::VkMat tensor;
    if (rgb.elembits() == (half ? 16 : 32)) tensor = rgb;
    else gpu.convert_packing(rgb, tensor, 1, half ? 2 : 1, command, net.opt);
    if (tensor.empty()) return false;
    auto extractor = net.create_extractor();
    ncnn::VkMat result;
    if (extractor.input(input, tensor) != 0 || extractor.extract(output, result, command) != 0 ||
        result.empty() || result.buffer() == VK_NULL_HANDLE || result.w != modelWidth || result.h != modelHeight || result.d != 1 ||
        result.c != 1 || result.elempack != 1) return false;
    depth = result;
    return true;
}

}
