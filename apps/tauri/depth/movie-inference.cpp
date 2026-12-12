// SPDX-License-Identifier: GPL-3.0-or-later
#include "movie-inference.h"
#include <chrono>
#include <stdexcept>

namespace spatial_depth {
bool MovieInference::supported(const ncnn::VulkanDevice& device) {
    // Both ncnn paths produce a pair of IEEE half values per 32-bit word.
    // SharedDepth verifies the actual buffer layout before the GPU transfer.
    return (device.info.support_fp16_storage() || device.info.support_fp16_packed()) && device.info.support_ycbcr_conversion() &&
        device.info.support_VK_KHR_swapchain() &&
        device.info.support_VK_ANDROID_external_memory_android_hardware_buffer() && device.info.support_VK_EXT_queue_family_foreign();
}

MovieInference::MovieInference(const ncnn::VulkanDevice& device, const char* graph, const char* weights,
                               const char* in, const char* out, int width, int height, const std::string& preprocess,
                               int standard, int range)
    : gpu(device), colorStandard(standard), colorRange(range), model(device, width, height), input(device), output(device, width, height) {
    if (!supported(device))
        throw std::runtime_error("The headset lacks the Vulkan features needed for depth playback");
    VkPhysicalDeviceProperties properties;
    vkGetPhysicalDeviceProperties(device.info.physicalDevice(), &properties);
    if (width <= 0 || height <= 0 || uint32_t(width) > properties.limits.maxImageDimension2D ||
        uint32_t(height) > properties.limits.maxImageDimension2D ||
        uint64_t(width) * height > properties.limits.maxStorageBufferRange / (3 * sizeof(float)))
        throw std::runtime_error("The selected depth tensors exceed the Vulkan device limits");
    if (!model.load(graph, weights, in, out)) throw std::runtime_error("Cannot load the Vulkan depth model");
    input.open(preprocess, model.options());
    output.open();
    worker = std::thread(&MovieInference::run, this);
}

bool MovieInference::submit(DepthRequest request, MovieImage&& image) {
    std::lock_guard lock(mutex);
    if (busy || result || error) return false;
    busy = true;
    pending.emplace(Job{request, std::move(image)});
    changed.notify_one();
    return true;
}

std::optional<MovieInference::Result> MovieInference::take() {
    std::lock_guard lock(mutex);
    if (error) std::rethrow_exception(error);
    auto ready = result;
    result.reset();
    return ready;
}

void MovieInference::drain() {
    std::unique_lock lock(mutex);
    changed.wait(lock, [this] { return !busy; });
    result.reset();
}

MovieInference::~MovieInference() {
    {
        std::lock_guard lock(mutex);
        stopping = true;
        changed.notify_one();
    }
    worker.join();
}

void MovieInference::run() {
    std::unique_lock lock(mutex);
    for (;;) {
        changed.wait(lock, [this] { return stopping || pending.has_value(); });
        if (stopping) return;
        auto job = std::move(*pending);
        pending.reset();
        lock.unlock();
        const auto start = std::chrono::steady_clock::now();
        std::exception_ptr failure;
        try { infer(job.image); }
        catch (...) { failure = std::current_exception(); }
        input.resetFrame();
        job.image.owner.reset(); // Release the decoder slot before waking teardown.
        const auto elapsed = std::chrono::steady_clock::now() - start;
        lock.lock();
        error = failure;
        result = Result{job.request, std::chrono::duration<double, std::milli>(elapsed).count()};
        busy = false;
        changed.notify_all();
    }
}

void MovieInference::infer(const MovieImage& image) {
    std::unique_ptr<AMediaFormat, decltype(&AMediaFormat_delete)> format(AMediaFormat_new(), AMediaFormat_delete);
    if (!format) throw std::bad_alloc();
    // AImage crops have exclusive right/bottom edges; MediaFormat uses inclusive edges.
    AMediaFormat_setInt32(format.get(), "crop-left", image.crop.left);
    AMediaFormat_setInt32(format.get(), "crop-right", image.crop.right - 1);
    AMediaFormat_setInt32(format.get(), "crop-top", image.crop.top);
    AMediaFormat_setInt32(format.get(), "crop-bottom", image.crop.bottom - 1);
    AMediaFormat_setInt32(format.get(), "color-standard", colorStandard);
    AMediaFormat_setInt32(format.get(), "color-range", colorRange);
    ncnn::VkCompute commands(&gpu);
    auto imported = input.record(image.buffer, image.dataspace, format.get(), nullptr,
                                 *model.options().blob_vkallocator, commands, depthWidth(), depthHeight());
    if (imported != VK_SUCCESS) throw std::runtime_error("Cannot import the decoder image (Vulkan " + std::to_string(imported) + ")");
    ncnn::VkMat depth;
    if (!model.record(input.tensor(), commands, depth)) throw std::runtime_error("Depth inference could not record the Vulkan graph");
    ncnn::VkMat half;
    if (depth.elembits() == 32) gpu.convert_packing(depth, half, 1, 2, commands, model.options());
    output.record(commands, depth.elembits() == 32 ? half : depth);
    if (commands.submit_and_wait() != 0) throw std::runtime_error("Depth inference submission failed");
    output.publish();
}
}
