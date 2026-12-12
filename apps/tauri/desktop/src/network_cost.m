#include <stdbool.h>
#import <Network/Network.h>
#import <dispatch/dispatch.h>

bool mm_has_web_data_stores(void) {
    if (@available(macOS 14.0, *)) return true;
    return false;
}

// Sample only when network-dependent settings are being applied. This runs
// on a blocking worker, never the main queue. A path may not be available.
int mm_network_cost(void) {
    @autoreleasepool {
        nw_path_monitor_t monitor = nw_path_monitor_create();
        dispatch_semaphore_t first = dispatch_semaphore_create(0);
        __block int result = -1;
        __block bool sampled = false;
        nw_path_monitor_set_queue(monitor, dispatch_queue_create("dev.mediamanager.network-cost", DISPATCH_QUEUE_SERIAL));
        nw_path_monitor_set_update_handler(monitor, ^(nw_path_t path) {
            if (sampled) return;
            sampled = true;
            if (nw_path_get_status(path) == nw_path_status_satisfied) {
                result = nw_path_is_expensive(path);
                if (@available(macOS 10.15, *)) {
                    if (nw_path_is_constrained(path)) result = 1;
                }
            }
            dispatch_semaphore_signal(first);
        });
        nw_path_monitor_start(monitor);
        long timeout = dispatch_semaphore_wait(first, dispatch_time(DISPATCH_TIME_NOW, 500 * NSEC_PER_MSEC));
        nw_path_monitor_cancel(monitor);
        return timeout ? -1 : result;
    }
}
