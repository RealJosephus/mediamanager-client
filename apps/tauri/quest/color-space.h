#pragma once

#include <stdbool.h>
#include <openxr/openxr.h>

XrResult mm_set_rec709_output(XrInstance instance, XrSession session, bool enabled, bool *selected);
