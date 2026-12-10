// SPDX-License-Identifier: GPL-3.0-or-later
#pragma once

#include "android-input.h"
#include "frame-history.h"
#include "shared-depth.h"
#include <media/NdkImageReader.h>
#include <condition_variable>
#include <exception>
#include <memory>
#include <mutex>
#include <thread>

namespace spatial_depth {
struct DeleteImage { void operator()(AImage* image) const { AImage_delete(image); } };
struct MovieImage {
    std::unique_ptr<AImage, DeleteImage> owner;
    AHardwareBuffer* buffer{};
    AImageCropRect crop{};
    int32_t dataspace{};
};

class MovieInference {
public:
    static bool supported(const ncnn::VulkanDevice& gpu);
    MovieInference(const ncnn::VulkanDevice& gpu, const char* graph, const char* weights, const char* in, const char* out,
                   int width, int height, const std::string& preprocess, int colorStandard, int colorRange);
    ~MovieInference();
    AHardwareBuffer* resultBuffer() const { return output.buffer(); }
    int depthWidth() const { return model.inputWidth(); }
    int depthHeight() const { return model.inputHeight(); }
    bool submit(DepthRequest request, MovieImage&& image);
    struct Result { DepthRequest request; double milliseconds; };
    std::optional<Result> take();
    void drain();

private:
    void run();
    void infer(const MovieImage& image);
    const ncnn::VulkanDevice& gpu;
    const int colorStandard, colorRange;
    VulkanModel model;
    AndroidInput input;
    SharedDepth output;
    struct Job { DepthRequest request; MovieImage image; };
    std::mutex mutex;
    std::condition_variable changed;
    std::optional<Job> pending;
    std::optional<Result> result;
    std::exception_ptr error;
    bool busy{}, stopping{};
    std::thread worker;
};
}
