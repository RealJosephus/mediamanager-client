#pragma once

#include "vulkan-model.h"
#include <android/native_window.h>
#include <media/NdkMediaFormat.h>
#include <functional>

void decode_movie(const char* movie, ANativeWindow* window,
                  const std::function<void(int, int64_t, AMediaFormat*, AMediaFormat*)>& observe);
int run_depth_presentation(const ncnn::VulkanDevice& gpu, char** args);

void run_decoded_frames(const ncnn::VulkanDevice& gpu, const spatial_depth::VulkanModel& model,
                        const char* movie, const char* depths, const char* tensors, const char* preprocess);
