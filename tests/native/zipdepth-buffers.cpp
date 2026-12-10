#include "vulkan-model.h"
#include "depth-history.h"
#include <gpu.h>

#include <array>
#include <fstream>
#include <iostream>
#include <stdexcept>
#include <string>
#ifdef __ANDROID__
#include "zipdepth-decoder.h"
#endif

namespace {
constexpr int width = 512, height = 288;
constexpr int pixels = width * height;

void require(bool condition, const char* message) {
    if (!condition) throw std::runtime_error(message);
}

void check_history(const std::array<ncnn::VkMat, 2>& maps) {
    spatial_depth::DepthHistory history;
    constexpr int64_t frame = 16667;
    const auto first = history.request(0);
    const auto second = history.request(frame);
    const auto late = history.request(2 * frame);
    require(history.complete(second, maps[1]), "Dropped a completed frame");
    require(history.at(0, frame).map.empty(), "Displayed a future map");
    require(history.complete(first, maps[0]), "Dropped an in-flight predecessor");
    require(!history.complete(first, maps[1]), "Replaced a completed timestamp");
    require(history.at(frame - 1, frame).map.data == maps[0].data, "Could not display the earlier frame");
    auto held = history.at(2 * frame, frame);
    require(held.ptsUs == frame && held.map.data == maps[1].data, "Wrong map or source timestamp at the age limit");
    require(history.at(2 * frame + 1, frame).map.empty(), "Displayed an expired map");
    require(history.complete(history.request(3 * frame), maps[0]), "Dropped the next frame");
    require(!history.complete(first, maps[0]) && history.at(0, frame).map.empty(), "Retained more than two completed frames");

    history.reset();
    require(history.at(3 * frame, frame).map.empty(), "Carried a depth map across a cut");
    const auto nextScene = history.request(0);
    require(history.complete(nextScene, maps[0]), "Could not accept a backward seek");
    require(!history.complete(late, maps[1]), "Accepted a late result from before the cut");
    require(history.at(0, 0).map.data == maps[0].data && held.map.data == maps[1].data, "Reused a map held by the display");
    require(history.at(0, -1).map.empty(), "Accepted a negative maximum age");
    history.reset();
    require(history.complete(history.request(INT64_MIN), maps[0]) &&
            history.at(INT64_MAX, INT64_MAX).map.empty(), "Overflowed the frame age");
}

int run(int argc, char** args) {
    const int device_index = std::stoi(args[1]);
    require(device_index >= 0 && device_index < ncnn::get_gpu_count(), "Invalid Vulkan device");
    auto* device = ncnn::get_gpu_device(device_index);
    require(device != nullptr, "Could not open Vulkan device");
#ifdef __ANDROID__
    if (argc == 12) return run_depth_presentation(*device, args);
#endif
    spatial_depth::VulkanModel model(*device, width, height);
    require(!model.load(args[2], args[3], "missing", args[5]), "Accepted an invalid input name");
    require(model.load(args[2], args[3], args[4], args[5]), "Could not load the Vulkan model");
    require(!model.load(args[2], args[3], args[4], args[5]), "Replaced a live model");
    const auto& options = model.options();
#ifdef __ANDROID__
    if (argc == 10) {
        run_decoded_frames(*device, model, args[6], args[7], args[8], args[9]);
        return 0;
    }
#else
    (void)argc;
#endif

    std::ifstream frames(args[6], std::ios::binary);
    std::ofstream depths(args[7], std::ios::binary);
    require(frames && depths, "Could not open the fixture files");
    for (int pair = 0; pair < 2; ++pair) {
        std::array<ncnn::VkMat, 2> inputs, outputs;
        {
            ncnn::VkCompute upload(device);
            for (auto& input : inputs) {
                ncnn::Mat rgb(width, height, 3);
                require(!rgb.empty() && rgb.cstep == pixels, "Unexpected input layout");
                frames.read(static_cast<char*>(rgb.data), 3 * pixels * sizeof(float));
                require(frames.good(), "Incomplete RGB frame");
                upload.record_upload(rgb, input, options);
                require(!input.empty() && input.buffer() != VK_NULL_HANDLE, "Missing input buffer");
            }
            require(upload.submit_and_wait() == 0, "Fixture upload failed");
        }

        ncnn::VkCompute inference(device);
        ncnn::VkMat invalid(12, 12, 1, sizeof(float), 1, options.blob_vkallocator);
        require(!model.record(invalid, inference, outputs[0]) && outputs[0].empty(), "Accepted an invalid RGB tensor");
        for (size_t i = 0; i < inputs.size(); ++i) {
            require(model.record(inputs[i], inference, outputs[i]), "The model did not produce a Vulkan depth buffer");
        }
        require(outputs[0].buffer() != outputs[1].buffer() || outputs[0].buffer_offset() != outputs[1].buffer_offset(),
                "Both frames reference the same depth map");
        require(inference.pending_dispatch_total() > 0 && inference.submit_and_wait() == 0, "Depth dispatch failed");
        check_history(outputs);

        ncnn::VkCompute download(device);
        std::array<ncnn::Mat, 2> observed;
        for (size_t i = 0; i < outputs.size(); ++i) download.record_download(outputs[i], observed[i], options);
        require(download.submit_and_wait() == 0, "Fixture readback failed");
        for (const auto& map : observed) {
            require(!map.empty() && map.elembits() == 32 && map.elempack == 1 && map.total() == pixels,
                    "Unexpected readback layout");
            depths.write(static_cast<const char*>(map.data), pixels * sizeof(float));
        }
    }
    depths.close();
    require(depths.good() && frames.peek() == std::ifstream::traits_type::eof(), "Unexpected fixture size");
    return 0;
}
}

int main(int argc, char** argv) {
    bool valid = argc == 8;
#ifdef __ANDROID__
    valid = valid || argc == 10 || argc == 12;
#endif
    if (!valid || ncnn::create_gpu_instance() != 0) return 1;
    int status = 0;
    try {
        status = run(argc, argv);
    } catch (const std::exception& error) {
        std::cerr << error.what() << '\n';
        status = 1;
    }
    ncnn::destroy_gpu_instance();
    return status;
}
