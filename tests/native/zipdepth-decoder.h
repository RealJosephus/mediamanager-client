#pragma once

#include "vulkan-model.h"

void run_decoded_frames(const ncnn::VulkanDevice& gpu, const zipdepth::VulkanModel& model,
                        const char* movie, const char* depths, const char* tensors);
