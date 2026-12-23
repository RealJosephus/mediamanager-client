#define XR_USE_GRAPHICS_API_VULKAN
#include <vulkan/vulkan.h>
#include <openxr/openxr_platform.h>
#include <arpa/inet.h>
#include <assert.h>
#include <math.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <time.h>
#include <unistd.h>
#include "actions.h"
#include "color-space.h"
#include "compute.h"
#include "space.h"
#include "remote/r_interface.h"

void check_stereo_screen(XrSession session, const XrGraphicsBindingVulkanKHR *gpu);

#define CHECK(call) do { XrResult result_ = (call); if (result_ != XR_SUCCESS) { \
    fprintf(stderr, "%s returned %d\n", #call, result_); exit(1); } } while (0)
#define LOAD(name) PFN_##name name; CHECK(xrGetInstanceProcAddr(instance, #name, (PFN_xrVoidFunction *)&name))

static void check_compute(VkPhysicalDevice gpu, const VkQueueFamilyProperties *families, uint32_t count)
{
    struct mm_compute_device compute;
    VkInstance independent;
    VkPhysicalDevice selected;
    assert(mm_open_compute_gpu(&independent, &selected) == VK_SUCCESS);
    assert(mm_read_compute_device(independent, selected, &compute) == VK_SUCCESS);
    vkDestroyInstance(independent, NULL);
    VkPhysicalDeviceProperties props;
    vkGetPhysicalDeviceProperties(gpu, &props);
    // Both instances run on the runner's only GPU, Mesa lavapipe.
    assert(!strcmp(compute.properties.deviceName, props.deviceName));
    int compute_only = -1;
    for (uint32_t i = 0; i < count; i++) {
        if (families[i].queueCount && (families[i].queueFlags & (VK_QUEUE_COMPUTE_BIT | VK_QUEUE_GRAPHICS_BIT)) == VK_QUEUE_COMPUTE_BIT) {
            compute_only = (int)i;
            break;
        }
    }
    uint32_t extension_count = 0;
    assert(vkEnumerateDeviceExtensionProperties(gpu, NULL, &extension_count, NULL) == VK_SUCCESS);
    VkExtensionProperties *gpu_extensions = calloc(extension_count, sizeof(*gpu_extensions));
    assert(gpu_extensions && vkEnumerateDeviceExtensionProperties(gpu, NULL, &extension_count, gpu_extensions) == VK_SUCCESS);
    bool android_buffer = false, swapchain = false;
    for (uint32_t i = 0; i < extension_count; i++) {
        android_buffer |= !strcmp(gpu_extensions[i].extensionName, "VK_ANDROID_external_memory_android_hardware_buffer");
        swapchain |= !strcmp(gpu_extensions[i].extensionName, VK_KHR_SWAPCHAIN_EXTENSION_NAME);
    }
    free(gpu_extensions);
    fprintf(stderr, "Vulkan GPU %s: queried compute family %d, AHB extension %d; runtime family %d, AHB extension %d\n",
            props.deviceName, compute.compute_family, compute.android_buffer, compute_only, android_buffer);
    assert(compute.compute_family == compute_only);
    assert(compute.general_compute_family >= 0 && (uint32_t)compute.general_compute_family < count);
    assert(families[compute.general_compute_family].queueFlags & VK_QUEUE_COMPUTE_BIT);
    assert(compute.android_buffer == android_buffer);
    assert(compute.swapchain == swapchain);
    VkPhysicalDeviceVulkan12Features v12 = {.sType = VK_STRUCTURE_TYPE_PHYSICAL_DEVICE_VULKAN_1_2_FEATURES};
    VkPhysicalDeviceVulkan11Features v11 = {.sType = VK_STRUCTURE_TYPE_PHYSICAL_DEVICE_VULKAN_1_1_FEATURES, .pNext = &v12};
    VkPhysicalDeviceFeatures2 features = {.sType = VK_STRUCTURE_TYPE_PHYSICAL_DEVICE_FEATURES_2, .pNext = &v11};
    assert(props.apiVersion >= VK_API_VERSION_1_2);
    vkGetPhysicalDeviceFeatures2(gpu, &features);
    assert(compute.arithmetic16 == (v12.shaderFloat16 == VK_TRUE));
    assert(compute.storage16 == (v11.storageBuffer16BitAccess == VK_TRUE));
    printf("Vulkan GPU %s, FP16 arithmetic %d, 16-bit storage %d, compute-only queue family %d\n",
           props.deviceName, compute.arithmetic16, compute.storage16, compute.compute_family);
}

static void send_input(int fd, const struct r_remote_data *packet)
{
    size_t sent = 0;
    while (sent < sizeof(*packet)) {
        ssize_t count = send(fd, (const char *)packet + sent, sizeof(*packet) - sent, 0);
        assert(count > 0);
        sent += (size_t)count;
    }
}

static void set_buttons(int fd, struct r_remote_data *packet, bool toggle, bool leave)
{
    // Monado's virtual Index controllers expose both the Touch and simple-controller bindings.
    packet->right.a_click = toggle;
    packet->right.trigger_value.x = toggle ? 1.0f : 0.0f;
    packet->right.b_click = packet->left.b_click = leave;
    send_input(fd, packet);
}

static void expect_edge(XrSession session, struct mm_movie_actions *actions, enum mm_movie_command expected)
{
    for (int attempt = 0; attempt < 120; attempt++) {
        enum mm_movie_command command;
        CHECK(mm_read_movie_actions(session, actions, true, &command));
        if (command == expected) return;
        assert(command == MM_MOVIE_NONE);
        nanosleep(&(const struct timespec){.tv_nsec = 8000000}, NULL);
    }
    fprintf(stderr, "Timed out waiting for controller command %d\n", expected);
    exit(1);
}

static XrTime frame(XrSession session)
{
    XrFrameState state = {.type = XR_TYPE_FRAME_STATE};
    XrFrameWaitInfo wait = {.type = XR_TYPE_FRAME_WAIT_INFO};
    XrFrameBeginInfo begin = {.type = XR_TYPE_FRAME_BEGIN_INFO};
    CHECK(xrWaitFrame(session, &wait, &state));
    CHECK(xrBeginFrame(session, &begin));
    XrFrameEndInfo end = {.type = XR_TYPE_FRAME_END_INFO, .displayTime = state.predictedDisplayTime,
        .environmentBlendMode = XR_ENVIRONMENT_BLEND_MODE_OPAQUE};
    CHECK(xrEndFrame(session, &end));
    return state.predictedDisplayTime;
}

static XrPosef locate(XrSpace head, XrSpace reference, XrTime time)
{
    XrSpaceLocation relative = {.type = XR_TYPE_SPACE_LOCATION};
    CHECK(xrLocateSpace(head, reference, time, &relative));
    const XrSpaceLocationFlags required = XR_SPACE_LOCATION_POSITION_VALID_BIT | XR_SPACE_LOCATION_ORIENTATION_VALID_BIT;
    assert((relative.locationFlags & required) == required);
    return relative.pose;
}

static void check_screen_position(XrSession session, int fd, struct r_remote_data *packet)
{
    XrReferenceSpaceCreateInfo info = {.type = XR_TYPE_REFERENCE_SPACE_CREATE_INFO,
        .referenceSpaceType = XR_REFERENCE_SPACE_TYPE_LOCAL, .poseInReferenceSpace.orientation.w = 1};
    XrSpace local, head;
    struct mm_movie_screen screen = {0};
    bool changed;
    CHECK(xrCreateReferenceSpace(session, &info, &local));
    info.referenceSpaceType = XR_REFERENCE_SPACE_TYPE_VIEW;
    CHECK(xrCreateReferenceSpace(session, &info, &head));
    XrTime now = frame(session);
    CHECK(mm_position_screen(&screen, session, head, local, now, &changed));
    assert(changed && screen.space);
    // Move the headset and roll it 60 degrees, as when watching while lying on one side.
    packet->head.center.position.x += 0.75f;
    packet->head.center.orientation.z = 0.5f;
    packet->head.center.orientation.w = 0.8660254f;
    set_buttons(fd, packet, false, false);
    XrPosef moved = {0};
    for (int attempt = 0; attempt < 120; attempt++) {
        now = frame(session);
        CHECK(mm_position_screen(&screen, session, head, local, now, &changed));
        assert(!changed);
        moved = locate(head, screen.space, now);
        if (fabsf(moved.position.x) > 0.6f && fabsf(moved.orientation.z) > 0.45f) break;
    }
    assert(fabsf(moved.position.x) > 0.6f && fabsf(moved.orientation.z) > 0.45f);
    // Inject only the change notification. Both poses and the new reference
    // space come from the running compositor at their predicted display times.
    XrEventDataReferenceSpaceChangePending event = {.type = XR_TYPE_EVENT_DATA_REFERENCE_SPACE_CHANGE_PENDING,
        .session = session, .referenceSpaceType = XR_REFERENCE_SPACE_TYPE_LOCAL, .changeTime = now + 1};
    CHECK(mm_schedule_origin_change(&screen, session, &event));
    CHECK(mm_position_screen(&screen, session, head, local, now, &changed));
    assert(!changed && fabsf(locate(head, screen.space, now).position.x) > 0.6f);
    now = frame(session);
    CHECK(mm_position_screen(&screen, session, head, local, now, &changed));
    assert(changed && screen.space && !screen.pending);
    XrPosef aligned = locate(head, screen.space, now);
    assert(fabsf(aligned.orientation.w) > 0.999f && fabsf(aligned.position.x) < 0.001f);
    assert(fabsf(aligned.position.y) < 0.001f && fabsf(aligned.position.z) < 0.001f);
    printf("Fixed screen retained %.3f m / %.3f roll quaternion; recentered at %.3f m\n",
           moved.position.x, moved.orientation.z, aligned.position.x);
    mm_release_screen(&screen);
    CHECK(xrDestroySpace(head));
    CHECK(xrDestroySpace(local));
}

int main(void)
{
    uint32_t extension_count = 0;
    CHECK(xrEnumerateInstanceExtensionProperties(NULL, 0, &extension_count, NULL));
    XrExtensionProperties *available = calloc(extension_count, sizeof(*available));
    assert(available);
    for (uint32_t i = 0; i < extension_count; i++) available[i].type = XR_TYPE_EXTENSION_PROPERTIES;
    CHECK(xrEnumerateInstanceExtensionProperties(NULL, extension_count, &extension_count, available));
    bool color_space = false;
    for (uint32_t i = 0; i < extension_count; i++)
        if (!strcmp(available[i].extensionName, XR_FB_COLOR_SPACE_EXTENSION_NAME)) color_space = true;
    free(available);
    const char *extensions[] = {XR_KHR_VULKAN_ENABLE2_EXTENSION_NAME, XR_FB_COLOR_SPACE_EXTENSION_NAME};
    XrInstanceCreateInfo create = {.type = XR_TYPE_INSTANCE_CREATE_INFO,
        .applicationInfo = {.applicationName = "Movie input test", .apiVersion = XR_MAKE_VERSION(1, 0, 0)},
        .enabledExtensionCount = color_space ? 2 : 1, .enabledExtensionNames = extensions};
    XrInstance instance;
    CHECK(xrCreateInstance(&create, &instance));
    XrInstanceProperties runtime = {.type = XR_TYPE_INSTANCE_PROPERTIES};
    CHECK(xrGetInstanceProperties(instance, &runtime));
    printf("Movie input runtime: %s\n", runtime.runtimeName);
    XrSystemGetInfo request = {.type = XR_TYPE_SYSTEM_GET_INFO, .formFactor = XR_FORM_FACTOR_HEAD_MOUNTED_DISPLAY};
    XrSystemId system;
    CHECK(xrGetSystem(instance, &request, &system));
    LOAD(xrGetVulkanGraphicsRequirements2KHR);
    LOAD(xrCreateVulkanInstanceKHR);
    LOAD(xrGetVulkanGraphicsDevice2KHR);
    LOAD(xrCreateVulkanDeviceKHR);
    XrGraphicsRequirementsVulkan2KHR requirements = {.type = XR_TYPE_GRAPHICS_REQUIREMENTS_VULKAN2_KHR};
    CHECK(xrGetVulkanGraphicsRequirements2KHR(instance, system, &requirements));
    VkApplicationInfo app = {.sType = VK_STRUCTURE_TYPE_APPLICATION_INFO, .apiVersion = VK_API_VERSION_1_1};
    VkInstanceCreateInfo vk_create = {.sType = VK_STRUCTURE_TYPE_INSTANCE_CREATE_INFO, .pApplicationInfo = &app};
    XrVulkanInstanceCreateInfoKHR vk_info = {.type = XR_TYPE_VULKAN_INSTANCE_CREATE_INFO_KHR, .systemId = system,
        .pfnGetInstanceProcAddr = vkGetInstanceProcAddr, .vulkanCreateInfo = &vk_create};
    XrGraphicsBindingVulkan2KHR binding = {.type = XR_TYPE_GRAPHICS_BINDING_VULKAN2_KHR};
    VkResult vk_result;
    CHECK(xrCreateVulkanInstanceKHR(instance, &vk_info, &binding.instance, &vk_result));
    assert(vk_result == VK_SUCCESS);
    XrVulkanGraphicsDeviceGetInfoKHR gpu = {.type = XR_TYPE_VULKAN_GRAPHICS_DEVICE_GET_INFO_KHR,
        .systemId = system, .vulkanInstance = binding.instance};
    CHECK(xrGetVulkanGraphicsDevice2KHR(instance, &gpu, &binding.physicalDevice));
    uint32_t count = 0;
    vkGetPhysicalDeviceQueueFamilyProperties(binding.physicalDevice, &count, NULL);
    VkQueueFamilyProperties *families = calloc(count, sizeof(*families));
    assert(count > 0 && families);
    vkGetPhysicalDeviceQueueFamilyProperties(binding.physicalDevice, &count, families);
    check_compute(binding.physicalDevice, families, count);
    while (binding.queueFamilyIndex < count && !(families[binding.queueFamilyIndex].queueFlags & VK_QUEUE_GRAPHICS_BIT))
        binding.queueFamilyIndex++;
    free(families);
    assert(binding.queueFamilyIndex < count);
    float priority = 1;
    VkDeviceQueueCreateInfo queue = {.sType = VK_STRUCTURE_TYPE_DEVICE_QUEUE_CREATE_INFO,
        .queueFamilyIndex = binding.queueFamilyIndex, .queueCount = 1, .pQueuePriorities = &priority};
    VkDeviceCreateInfo device = {.sType = VK_STRUCTURE_TYPE_DEVICE_CREATE_INFO,
        .queueCreateInfoCount = 1, .pQueueCreateInfos = &queue};
    XrVulkanDeviceCreateInfoKHR vk_device = {.type = XR_TYPE_VULKAN_DEVICE_CREATE_INFO_KHR, .systemId = system,
        .pfnGetInstanceProcAddr = vkGetInstanceProcAddr, .vulkanPhysicalDevice = binding.physicalDevice,
        .vulkanCreateInfo = &device};
    CHECK(xrCreateVulkanDeviceKHR(instance, &vk_device, &binding.device, &vk_result));
    assert(vk_result == VK_SUCCESS);
    XrSessionCreateInfo session_info = {.type = XR_TYPE_SESSION_CREATE_INFO, .next = &binding, .systemId = system};
    XrSession session;
    CHECK(xrCreateSession(instance, &session_info, &session));
    bool selected;
    CHECK(mm_set_rec709_output(instance, session, color_space, &selected));
    if (!color_space) assert(!selected);
    printf("Movie color space extension: %s, Rec. 709 selected: %s\n", color_space ? "yes" : "no", selected ? "yes" : "no");
    struct mm_movie_actions actions = {0};
    CHECK(mm_attach_movie_actions(instance, session, true, &actions));
    bool running = false, focused = false;
    while (!focused) {
        XrEventDataBuffer event = {.type = XR_TYPE_EVENT_DATA_BUFFER};
        XrResult result;
        while ((result = xrPollEvent(instance, &event)) == XR_SUCCESS) {
            if (event.type == XR_TYPE_EVENT_DATA_SESSION_STATE_CHANGED) {
                XrSessionState state = ((XrEventDataSessionStateChanged *)&event)->state;
                if (state == XR_SESSION_STATE_READY) {
                    XrSessionBeginInfo begin = {.type = XR_TYPE_SESSION_BEGIN_INFO,
                        .primaryViewConfigurationType = XR_VIEW_CONFIGURATION_TYPE_PRIMARY_STEREO};
                    CHECK(xrBeginSession(session, &begin));
                    running = true;
                }
                focused = state == XR_SESSION_STATE_FOCUSED;
            }
            event = (XrEventDataBuffer){.type = XR_TYPE_EVENT_DATA_BUFFER};
        }
        assert(result == XR_EVENT_UNAVAILABLE);
        if (running) frame(session);
        else nanosleep(&(const struct timespec){.tv_nsec = 10000000}, NULL);
    }
    int fd = socket(AF_INET, SOCK_STREAM, 0);
    struct sockaddr_in address = {.sin_family = AF_INET, .sin_port = htons(4242),
        .sin_addr.s_addr = htonl(INADDR_LOOPBACK)};
    assert(fd >= 0 && connect(fd, (struct sockaddr *)&address, sizeof(address)) == 0);
    struct r_remote_data packet;
    // The test driver publishes its initial and current poses when the client connects.
    for (int i = 0; i < 2; i++) assert(recv(fd, &packet, sizeof(packet), MSG_WAITALL) == sizeof(packet));
    assert(packet.left.active && packet.right.active);
    expect_edge(session, &actions, MM_MOVIE_NONE);
    set_buttons(fd, &packet, true, false);
    expect_edge(session, &actions, MM_MOVIE_TOGGLE);
    for (int i = 0; i < 4; i++) expect_edge(session, &actions, MM_MOVIE_NONE);
    set_buttons(fd, &packet, false, false);
    nanosleep(&(const struct timespec){.tv_nsec = 50000000}, NULL);
    expect_edge(session, &actions, MM_MOVIE_NONE);
    enum mm_movie_command command;
    CHECK(mm_read_movie_actions(session, &actions, false, &command));
    assert(command == MM_MOVIE_NONE);
    set_buttons(fd, &packet, true, false);
    nanosleep(&(const struct timespec){.tv_nsec = 50000000}, NULL);
    expect_edge(session, &actions, MM_MOVIE_NONE);
    expect_edge(session, &actions, MM_MOVIE_NONE);
    set_buttons(fd, &packet, true, true);
    expect_edge(session, &actions, MM_MOVIE_LEAVE);
    packet.right.thumbstick_click = true;
    packet.left.trigger_value.x = 1;
    set_buttons(fd, &packet, false, false);
    expect_edge(session, &actions, MM_MOVIE_CENTER);
    packet.right.thumbstick_click = false;
    packet.left.trigger_value.x = 0;
    XrBoundSourcesForActionEnumerateInfo sources = {.type = XR_TYPE_BOUND_SOURCES_FOR_ACTION_ENUMERATE_INFO,
        .action = actions.background};
    uint32_t source_count = 0;
    XrPath paths[8];
    CHECK(xrEnumerateBoundSourcesForAction(session, &sources, 8, &source_count, paths));
    assert(source_count > 0);
    char source[XR_MAX_PATH_LENGTH];
    uint32_t length;
    CHECK(xrPathToString(instance, paths[0], sizeof(source), &length, source));
    printf("Background switch is bound to %s\n", source);
    if (strstr(source, "/hand/left/")) packet.left.a_click = true;
    else { assert(strstr(source, "/hand/right/")); packet.right.b_click = true; }
    send_input(fd, &packet);
    expect_edge(session, &actions, MM_MOVIE_BACKGROUND);
    expect_edge(session, &actions, MM_MOVIE_NONE);
    packet.left.a_click = false;
    packet.right.b_click = false;
    send_input(fd, &packet);
    sources.action = actions.depth;
    CHECK(xrEnumerateBoundSourcesForAction(session, &sources, 8, &source_count, paths));
    if (source_count) { // Only Touch has a free Y button; the simple controller keeps its four existing actions.
        packet.left.b_click = true;
        send_input(fd, &packet);
        expect_edge(session, &actions, MM_MOVIE_DEPTH);
        expect_edge(session, &actions, MM_MOVIE_NONE);
        packet.left.b_click = false;
        send_input(fd, &packet);
    }
    sources.action = actions.swap;
    CHECK(xrEnumerateBoundSourcesForAction(session, &sources, 8, &source_count, paths));
    if (source_count) {
        packet.left.thumbstick_click = true;
        send_input(fd, &packet);
        expect_edge(session, &actions, MM_MOVIE_SWAP);
        expect_edge(session, &actions, MM_MOVIE_NONE);
        packet.left.thumbstick_click = false;
        send_input(fd, &packet);
    }
    sources.action = actions.screen;
    CHECK(xrEnumerateBoundSourcesForAction(session, &sources, 8, &source_count, paths));
    if (source_count) {
        packet.right.thumbstick_touch = true;
        packet.right.thumbstick.x = 0.7f;
        packet.right.thumbstick.y = -0.9f;
        send_input(fd, &packet);
        for (int attempt = 0; attempt < 120; ++attempt) {
            expect_edge(session, &actions, MM_MOVIE_NONE);
            if (actions.right.x > 0.5f && actions.right.y < -0.7f) break;
            nanosleep(&(const struct timespec){.tv_nsec = 8000000}, NULL);
        }
        assert(actions.right.x > 0.5f && actions.right.y < -0.7f);
        CHECK(mm_read_movie_actions(session, &actions, false, &command));
        assert(!actions.right.x && !actions.right.y);
        for (int i = 0; i < 3; ++i) {
            expect_edge(session, &actions, MM_MOVIE_NONE);
            assert(!actions.right.x && !actions.right.y);
        }
        packet.right.thumbstick.x = packet.right.thumbstick.y = 0;
        packet.right.thumbstick_touch = false;
        send_input(fd, &packet);
    }
    check_screen_position(session, fd, &packet);
    check_stereo_screen(session, &binding);
    close(fd);
    CHECK(xrDestroySession(session));
    CHECK(xrDestroyActionSet(actions.set));
    CHECK(xrDestroyInstance(instance));
    vkDestroyDevice(binding.device, NULL);
    vkDestroyInstance(binding.instance, NULL);
    puts("Play/pause, held and released input, focus recovery, background switch and return to panel passed");
    return 0;
}
