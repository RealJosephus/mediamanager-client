#include "zipdepth-decoder.h"
#include "android-input.h"
#include "depth-history.h"
#include <android/data_space.h>
#include <media/NdkImageReader.h>
#include <media/NdkMediaCodec.h>
#include <media/NdkMediaExtractor.h>
#include <algorithm>
#include <chrono>
#include <cmath>
#include <cstdio>
#include <dlfcn.h>
#include <fstream>
#include <iostream>
#include <memory>
#include <stdexcept>
#include <sys/stat.h>
#include <thread>
#include <unistd.h>

namespace {
using Clock = std::chrono::steady_clock;
constexpr int width = 512, height = 288;

void check(bool valid, const char* message) {
    if (!valid) throw std::runtime_error(message);
}

void write_floats(std::ostream& out, const ncnn::Mat& result, int channels) {
    check(!result.empty() && result.elembits() == 32 && result.elempack == 1 && result.w == width &&
          result.h == height && result.c == channels && result.total() == static_cast<size_t>(width * height * channels),
          "Unexpected observed tensor shape");
    out.write(static_cast<const char*>(result.data), result.total() * sizeof(float));
    check(out.good(), "Writing the observation failed");
}

// Rebind the same opaque buffer with a non-origin visible rectangle. The
// geometry and destination change, but the immutable sampler must survive.
void check_rebinding(AHardwareBuffer* buffer, int32_t dataspace, AMediaFormat* output, AMediaFormat* track,
                     const ncnn::VulkanDevice& gpu, const ncnn::Option& options, spatial_depth::AndroidInput& frame,
                     const ncnn::Mat& original, bool change_range) {
    constexpr int pad = 16, w = width - 2 * pad, h = height - 2 * pad;
    std::unique_ptr<AMediaFormat, decltype(&AMediaFormat_delete)> crop(AMediaFormat_new(), AMediaFormat_delete);
    check(crop != nullptr, "Could not describe the visible region");
    for (const char* key : {"color-standard", "color-range", "color-transfer"}) {
        int32_t value = 0;
        if (output && AMediaFormat_getInt32(output, key, &value)) AMediaFormat_setInt32(crop.get(), key, value);
    }
    AMediaFormat_setInt32(crop.get(), "crop-left", pad);
    AMediaFormat_setInt32(crop.get(), "crop-top", pad);
    AMediaFormat_setInt32(crop.get(), "crop-right", width - pad - 1);
    AMediaFormat_setInt32(crop.get(), "crop-bottom", height - pad - 1);
    auto sample = [&](int32_t space) {
        ncnn::VkCompute commands(&gpu);
        check(frame.record(buffer, space, crop.get(), track, *options.blob_vkallocator, commands, w, h) == VK_SUCCESS,
              "Could not rebind the crop");
        check(commands.submit_and_wait() == 0, "Cropped conversion failed");
        ncnn::VkCompute download(&gpu);
        ncnn::Mat result;
        download.record_download(frame.tensor(), result, options);
        check(download.submit_and_wait() == 0 && result.elembits() == 32 && result.elempack == 1 &&
              result.w == w && result.h == h && result.c == 3, "Missing cropped output");
        frame.resetFrame();
        return result;
    };
    const ncnn::Mat visible = sample(dataspace);
    float error = 0;
    for (int c = 0; c < 3; ++c) {
        const ncnn::Mat src = original.channel(c), dst = visible.channel(c);
        for (int y = 0; y < h; ++y) {
            const float* a = src.row(y + pad);
            const float* b = dst.row(y);
            for (int x = 0; x < w; ++x) {
                check(std::isfinite(b[x]), "Non-finite cropped sample");
                error = std::max(error, std::abs(a[x + pad] - b[x]));
            }
        }
    }
    std::cout << "Visible 480x256 RGB max error " << error << ", pipelines " << frame.pipelineBuilds() << std::endl;
    check(error < 0.005f && frame.pipelineBuilds() == 1, "The crop changed the pixels or rebuilt the pipeline");
    if (change_range) {
        const bool converts = frame.usesYcbcrMatrix();
        const auto full = sample(ADATASPACE_STANDARD_BT709 | ADATASPACE_RANGE_FULL);
        check(frame.pipelineBuilds() == (converts ? 2u : 1u), "Wrong sampler for full-range input");
        const auto limited = sample(ADATASPACE_BT709);
        check(frame.pipelineBuilds() == (converts ? 3u : 1u), "Wrong sampler for limited-range input");
        double delta = 0;
        for (int c = 0; c < 3; ++c) {
            const float* a = visible.channel(c);
            const float* b = full.channel(c);
            const float* restored = limited.channel(c);
            for (int i = 0; i < w * h; i++) {
                check(a[i] == restored[i], "The restored YCbCr conversion changed the picture");
                delta += std::abs(a[i] - b[i]);
            }
        }
        std::cout << "YCbCr " << converts << " range change mean RGB delta " << delta / (3 * w * h) << std::endl;
        check(converts ? delta > w * h * 0.003 : delta == 0, "Incorrect color range conversion");
    }
}

void observe(AImageReader* reader, int64_t pts, AMediaFormat* output, AMediaFormat* track,
             const ncnn::VulkanDevice& gpu, const spatial_depth::VulkanModel& model, spatial_depth::AndroidInput& frame,
             spatial_depth::DepthHistory& history, std::ostream& depths, std::ostream& tensors, bool change_range) {
    AImage* raw = nullptr;
    const auto deadline = Clock::now() + std::chrono::seconds(10);
    media_status_t status;
    // The synchronous acquire waits for the producer fence before handing the image to Vulkan.
    while ((status = AImageReader_acquireNextImage(reader, &raw)) == AMEDIA_IMGREADER_NO_BUFFER_AVAILABLE && Clock::now() < deadline)
        std::this_thread::sleep_for(std::chrono::milliseconds(2));
    std::unique_ptr<AImage, decltype(&AImage_delete)> image(raw, AImage_delete);
    check(status == AMEDIA_OK && image, "The decoder did not deliver an image");
    int32_t planes = -1;
    int64_t stamp = -1;
    AHardwareBuffer* buffer = nullptr;
    check(AImage_getNumberOfPlanes(image.get(), &planes) == AMEDIA_OK && planes == 0, "The decoder exposed CPU image planes");
    check(AImage_getTimestamp(image.get(), &stamp) == AMEDIA_OK && stamp == pts * 1000, "Unexpected decoder image timestamp");
    check(AImage_getHardwareBuffer(image.get(), &buffer) == AMEDIA_OK && buffer, "Missing decoder hardware buffer");

    const auto request = history.request(pts);
    ncnn::VkCompute inference(&gpu);
    using GetDataSpace = media_status_t (*)(const AImage*, int32_t*);
    auto get_dataspace = reinterpret_cast<GetDataSpace>(dlsym(RTLD_DEFAULT, "AImage_getDataSpace"));
    int32_t dataspace = 0;
    check(get_dataspace && get_dataspace(image.get(), &dataspace) == AMEDIA_OK, "Cannot read the decoded image dataspace");
    const auto& options = model.options();
    VkResult converted = frame.record(buffer, dataspace, output, track, *options.blob_vkallocator, inference,
                                      model.inputWidth(), model.inputHeight());
    if (converted != VK_SUCCESS) throw std::runtime_error("Recording the decoder input failed: " + std::to_string(converted));
    ncnn::VkMat depth;
    check(model.record(frame.tensor(), inference, depth), "The graph did not produce a Vulkan depth buffer");
    check(inference.submit_and_wait() == 0, "Submitting decoder input and inference failed");
    check(history.complete(request, depth), "Could not retain the decoded depth map");
    const auto presented = history.at(pts, 0);
    check(!presented.map.empty() && presented.ptsUs == pts, "No depth map for the decoded timestamp");

    // Only the test reads back the two tensors, after the model has consumed the decoder image.
    ncnn::VkCompute download(&gpu);
    ncnn::Mat observed_rgb, observed_depth;
    download.record_download(frame.tensor(), observed_rgb, options);
    download.record_download(presented.map, observed_depth, options);
    check(download.submit_and_wait() == 0, "Could not read the test observations");
    frame.resetFrame();
    write_floats(tensors, observed_rgb, 3);
    write_floats(depths, observed_depth, 1);
    check_rebinding(buffer, dataspace, output, track, gpu, options, frame, observed_rgb, change_range);
    std::cout << "Decoded opaque image at " << pts << " us with dataspace " << dataspace << " into a Vulkan depth map" << std::endl;
}
}

void run_decoded_frames(const ncnn::VulkanDevice& gpu, const spatial_depth::VulkanModel& model,
                        const char* movie, const char* depth_path, const char* tensor_path, const char* preprocess) {
    check(mm_decoder_dataspace(0x104, 6, 1) == ADATASPACE_BT709, "The image's legacy BT.709 tag must take precedence");
    check(mm_decoder_dataspace(ADATASPACE_STANDARD_BT709, 4, 2) == (ADATASPACE_STANDARD_BT709 | ADATASPACE_RANGE_LIMITED),
          "A missing range must retain the image's color standard");
    check(mm_decoder_dataspace(ADATASPACE_RANGE_FULL, 6, 2) == (ADATASPACE_STANDARD_BT2020 | ADATASPACE_RANGE_FULL),
          "A missing color standard must retain the image's range");
    check(mm_decoder_dataspace(0, 0, 0) == 0, "Unspecified color aspects must preserve the driver's defaults");
    std::ofstream depths(depth_path, std::ios::binary), tensors(tensor_path, std::ios::binary);
    check(depths && tensors, "Cannot create the GPU observations");
    AImageReader* raw = nullptr;
    check(AImageReader_newWithUsage(width, height, AIMAGE_FORMAT_PRIVATE, AHARDWAREBUFFER_USAGE_GPU_SAMPLED_IMAGE, 3, &raw) == AMEDIA_OK,
          "Cannot create a sampled image reader");
    std::unique_ptr<AImageReader, decltype(&AImageReader_delete)> reader(raw, AImageReader_delete);
    ANativeWindow* window = nullptr;
    check(AImageReader_getWindow(reader.get(), &window) == AMEDIA_OK && window, "Cannot get the decoder output surface");
    spatial_depth::DepthHistory history;
    spatial_depth::AndroidInput frameInput(gpu);
    std::ifstream shader(preprocess);
    check(shader.good(), "Cannot open the preprocessing fixture");
    frameInput.open({std::istreambuf_iterator<char>(shader), {}}, model.options());
    // Reopen the decoder without replacing the Vulkan model or its allocator.
    // This isolates decoder imports and raw inference from the eye compositor.
    for (int pass = 0; pass < 2; ++pass) {
        history.reset();
        decode_movie(movie, window, [&](int count, int64_t pts, AMediaFormat* output, AMediaFormat* track) {
            if (count >= 2) history.reset(); // The fixture changes shot on its third and fourth frames.
            observe(reader.get(), pts, output, track, gpu, model, frameInput, history, depths, tensors,
                    pass == 1 && count == 3);
        });
    }
}

void decode_movie(const char* movie, ANativeWindow* window,
                  const std::function<void(int, int64_t, AMediaFormat*, AMediaFormat*)>& frame) {
    std::unique_ptr<FILE, decltype(&fclose)> file(fopen(movie, "rb"), fclose);
    struct stat details{};
    check(file && fstat(fileno(file.get()), &details) == 0, "Cannot open the encoded movie");
    std::unique_ptr<AMediaExtractor, decltype(&AMediaExtractor_delete)> stream(AMediaExtractor_new(), AMediaExtractor_delete);
    check(stream && AMediaExtractor_setDataSourceFd(stream.get(), fileno(file.get()), 0, details.st_size) == AMEDIA_OK &&
          AMediaExtractor_getTrackCount(stream.get()) == 1 && AMediaExtractor_selectTrack(stream.get(), 0) == AMEDIA_OK,
          "Cannot select the video track");
    std::unique_ptr<AMediaFormat, decltype(&AMediaFormat_delete)> format(AMediaExtractor_getTrackFormat(stream.get(), 0), AMediaFormat_delete);
    const char* mime = nullptr;
    check(format && AMediaFormat_getString(format.get(), AMEDIAFORMAT_KEY_MIME, &mime), "Missing video format");
    std::unique_ptr<AMediaCodec, decltype(&AMediaCodec_delete)> codec(AMediaCodec_createDecoderByType(mime), AMediaCodec_delete);
    check(codec && AMediaCodec_configure(codec.get(), format.get(), window, nullptr, 0) == AMEDIA_OK &&
          AMediaCodec_start(codec.get()) == AMEDIA_OK, "Cannot start MediaCodec");

    bool end_input = false, end_output = false;
    std::unique_ptr<AMediaFormat, decltype(&AMediaFormat_delete)> outputFormat(nullptr, AMediaFormat_delete);
    int count = 0;
    int64_t last_pts = -1;
    auto deadline = Clock::now() + std::chrono::seconds(20);
    while (!end_output && Clock::now() < deadline) {
        ssize_t index = end_input ? -1 : AMediaCodec_dequeueInputBuffer(codec.get(), 2000);
        if (index >= 0) {
            size_t capacity = 0;
            auto* data = AMediaCodec_getInputBuffer(codec.get(), index, &capacity);
            check(data != nullptr && capacity > 0, "Missing codec input buffer");
            ssize_t bytes = AMediaExtractor_readSampleData(stream.get(), data, capacity);
            end_input = bytes < 0;
            check(end_input || static_cast<size_t>(bytes) <= capacity, "The encoded frame exceeds the codec input");
            const int64_t pts = end_input ? 0 : AMediaExtractor_getSampleTime(stream.get());
            check(AMediaCodec_queueInputBuffer(codec.get(), index, 0, end_input ? 0 : bytes, pts,
                  end_input ? AMEDIACODEC_BUFFER_FLAG_END_OF_STREAM : 0) == AMEDIA_OK, "Cannot queue the encoded frame");
            if (!end_input) AMediaExtractor_advance(stream.get());
        }
        AMediaCodecBufferInfo info{};
        index = AMediaCodec_dequeueOutputBuffer(codec.get(), &info, 2000);
        if (index == AMEDIACODEC_INFO_OUTPUT_FORMAT_CHANGED) {
            outputFormat.reset(AMediaCodec_getOutputFormat(codec.get()));
            if (outputFormat) std::cout << "Decoder output: " << AMediaFormat_toString(outputFormat.get()) << std::endl;
            continue;
        }
        if (index < 0) continue;
        end_output = (info.flags & AMEDIACODEC_BUFFER_FLAG_END_OF_STREAM) != 0;
        if (info.size > 0 && !(info.flags & AMEDIACODEC_BUFFER_FLAG_CODEC_CONFIG)) {
            check(info.presentationTimeUs > last_pts, "Decoder timestamps did not advance");
            last_pts = info.presentationTimeUs;
            // MediaCodec's default render timestamp on API 23+ is the buffer PTS in nanoseconds.
            // Use the same release operation as mpv's mediacodec_embed output.
            check(AMediaCodec_releaseOutputBuffer(codec.get(), index, true) == AMEDIA_OK, "Cannot render decoder output");
            frame(count, last_pts, outputFormat.get(), format.get());
            count++;
            deadline = Clock::now() + std::chrono::seconds(20);
        } else check(AMediaCodec_releaseOutputBuffer(codec.get(), index, false) == AMEDIA_OK, "Cannot release decoder output");
    }
    check(AMediaCodec_stop(codec.get()) == AMEDIA_OK && end_output && count == 4, "Incomplete decoded frame sequence");
}
