#import <AppKit/AppKit.h>
#import <AVFoundation/AVFoundation.h>
#import <QuartzCore/QuartzCore.h>
#include <math.h>
#include <stdbool.h>
#include <string.h>
#include <mpv/client.h>
#import "../../apps/tauri/desktop/src/picture_in_picture.m"

static mpv_handle *player;
static AVSampleBufferDisplayLayer *layer;
static CMTimebaseRef clockBase;
static unsigned loads;
static const char *profile;

static void mpvOK(int result, const char *action)
{
    if (result < 0) {
        fprintf(stderr, "%s failed: %s\n", action, mpv_error_string(result));
        exit(1);
    }
}

static NSString *property(const char *name)
{
    char *value = mpv_get_property_string(player, name);
    NSString *result = value ? [NSString stringWithUTF8String:value] : @"";
    mpv_free(value);
    return result;
}

static void waitFor(const char *action, bool (^done)(void))
{
    double until = CACurrentMediaTime() + 10;
    for (;;) @autoreleasepool {
        for (;;) {
            mpv_event *event = mpv_wait_event(player, 0);
            if (event->event_id == MPV_EVENT_NONE) break;
            if (event->event_id == MPV_EVENT_LOG_MESSAGE) {
                mpv_event_log_message *log = event->data;
                fprintf(stderr, "[%s] %s", log->prefix, log->text);
            }
            if (event->event_id == MPV_EVENT_FILE_LOADED) loads++;
            if (event->event_id == MPV_EVENT_END_FILE || event->event_id == MPV_EVENT_SHUTDOWN) {
                fprintf(stderr, "%s during %s\n", mpv_event_name(event->event_id), action);
                exit(1);
            }
        }
        if (layer.sampleBufferRenderer.error || CACurrentMediaTime() > until) {
            NSLog(@"%s %s failed. vo=%@ decoder=%@ time=%@ clock=%.3f rate=%.3f error=%@", profile, action,
                  property("current-vo"), property("hwdec-current"), property("time-pos"),
                  CMTimeGetSeconds(CMTimebaseGetTime(clockBase)), CMTimebaseGetRate(clockBase),
                  layer.sampleBufferRenderer.error);
            NSLog(@"Primary %@ (%@, %@ to %@), secondary %@ (%@, %@ to %@), layout %@ rows %@ collision %@",
                  property("sid"), property("sub-visibility"), property("sub-start"), property("sub-end"),
                  property("secondary-sid"), property("secondary-sub-visibility"),
                  property("secondary-sub-start"), property("secondary-sub-end"),
                  property("sub-layout"), property("sub-layout-rows"), property("sub-layout-collision"));
            exit(1);
        }
        if (done()) return;
        [NSRunLoop.currentRunLoop runUntilDate:[NSDate dateWithTimeIntervalSinceNow:0.01]];
    }
}

static unsigned delivered[MMRefresh + 1];

static void pictureEvent(void *output, uint32_t event, double value)
{
    if (output != (__bridge void *)layer || event > MMRefresh || (event == MMSkip && value != 2)) exit(1);
    delivered[event]++;
}

// Exercise the real delegate against the decoded layer. The separate desktop
// test owns presentation, keyboard input and window pixel checks.
static void checkRetiringPicture(NSView *view)
{
    MMDesktopPicture *owner = [MMDesktopPicture new];
    owner.view = view;
    owner.layer = layer;
    owner.event = pictureEvent;
    owner.seekable = YES;
    owner.duration = 12;
    AVPictureInPictureControllerContentSource *source = [[AVPictureInPictureControllerContentSource alloc]
        initWithSampleBufferDisplayLayer:layer playbackDelegate:owner];
    AVPictureInPictureController *controller = [[AVPictureInPictureController alloc] initWithContentSource:source];
    if (controller) {
        owner.controller = controller;
        __block unsigned completed = 0;
        [owner pictureInPictureControllerDidStartPictureInPicture:controller];
        [owner pictureInPictureController:controller setPlaying:YES];
        [owner pictureInPictureController:controller skipByInterval:CMTimeMake(2, 1) completionHandler:^{ completed++; }];
        waitFor("active picture controls", ^bool { return completed == 1; });
        if (delivered[MMStarted] != 1 || delivered[MMPlay] != 1 || delivered[MMSkip] != 1) exit(1);
        [owner pictureInPictureController:controller skipByInterval:CMTimeMake(3, 1) completionHandler:^{ completed++; }];
        [owner pictureInPictureControllerWillStopPictureInPicture:controller];
        [owner pictureInPictureControllerDidStartPictureInPicture:controller];
        [owner pictureInPictureController:controller setPlaying:YES];
        [owner pictureInPictureControllerDidStopPictureInPicture:controller];
        waitFor("retired picture controls", ^bool { return delivered[MMEnded] == 1; });
        if (completed != 2 || delivered[MMStarted] != 1 || delivered[MMPlay] != 1 || delivered[MMSkip] != 1 ||
            ![owner pictureInPictureControllerIsPlaybackPaused:controller] ||
            CMTIMERANGE_IS_VALID([owner pictureInPictureControllerTimeRangeForPlayback:controller])) exit(1);
        owner.controller = nil;
        controller.contentSource = nil;
        printf("AVKit ignored late transport and completed the pending skip\n");
    } else printf("AVKit sample controller unavailable\n");

    NSViewController<MMSystemPresenter> *presenter = systemPresenter();
    if (presenter) {
        memset(delivered, 0, sizeof(delivered));
        owner.presenter = presenter;
        owner.started = YES;
        owner.dismissing = NO;
        [owner pipActionPlay:presenter];
        [owner pipActionStop:presenter];
        [owner pipAction:presenter skipInterval:3];
        [owner pipDidClose:presenter];
        waitFor("presenter stop", ^bool { return delivered[MMEnded] == 1; });
        if (delivered[MMPlay] != 0 || delivered[MMPause] != 1 || delivered[MMSkip] != 0) exit(1);
        printf("System presenter delivered Stop once and discarded late playback commands\n");
    } else printf("Optional system presenter unavailable\n");
}

static void set(const char *name, const char *value)
{
    mpvOK(mpv_command(player, (const char *[]){ "set", name, value, NULL }), name);
}

enum Captions {
    ClearFrame, TextCaption, UpperVector, LowerGraphic, BothCaptions,
    OverlappingGraphics, StackedGraphics, SplitGraphics, GraphicsBar
};

static uint8_t isolated[108][192];

static bool verify_graphics(const uint8_t luma[108][192], enum Captions captions)
{
    int rows[2], n = 0, first = 108, expected = 0, observed = 0;
    bool previous = false;
    for (int y = 0; y < 108; y++) {
        bool covered = false;
        for (int x = 0; x < 192; x++) {
            if (isolated[y][x] > 210 && first == 108) first = y;
            if (luma[y][x] <= 210) continue;
            covered = true;
            observed++;
        }
        if (covered && !previous) {
            if (n == 2) return false;
            rows[n++] = y;
        }
        previous = covered;
    }
    if (first == 108) return false;
    if (captions == OverlappingGraphics)
        return n == 1 && abs(rows[0] - first) <= 1;
    if (n != 2) return false;
    if (captions == GraphicsBar) {
        // The underlay changes from lime to opaque black, so only compare
        // the opaque part of the two rectangles in the reserved quarter.
        return rows[0] >= 81 && rows[1] >= 94 && luma[4][4] < 30 &&
            luma[100][4] < 30 && luma[40][96] > 75 &&
            luma[88][96] > 220 && luma[101][96] > 220;
    }
    if (captions == StackedGraphics && rows[1] != first) return false;
    if (captions == SplitGraphics && (rows[0] > 8 || rows[1] < 90)) return false;
    // Both independently muxed PGS streams are copies of one display set.
    // Reverse the translations on the displayed CoreVideo sample itself.
    for (int y = first; y < 108; y++) {
        for (int x = 0; x < 192; x++) {
            if (isolated[y][x] <= 210) continue;
            for (int k = 0; k < 2; k++) {
                int dst = rows[k] + y - first;
                if (dst >= 108 || abs(luma[dst][x] - isolated[y][x]) > 2) return false;
                expected++;
            }
        }
    }
    return expected > 0 && observed == expected;
}

// Inspect the pixels returned by the real AVFoundation renderer after presentation.
// The first two segments have opposite chroma and neither contains white pixels.
static bool inspect(CVPixelBufferRef image, const char *step, bool green, enum Captions captions)
{
    if (!image) return false;
    const OSType format = CVPixelBufferGetPixelFormatType(image);
    bool ten = format == kCVPixelFormatType_420YpCbCr10BiPlanarVideoRange;
    bool bgra = format == kCVPixelFormatType_32BGRA;
    if ((format != kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange && !ten && !bgra) ||
        ten != (strcmp(profile, "ffv1-10") == 0) || bgra != (strcmp(profile, "ffv1-bgra") == 0) ||
        CVPixelBufferGetWidth(image) != 192 || CVPixelBufferGetHeight(image) != 108 ||
        CVPixelBufferLockBaseAddress(image, kCVPixelBufferLock_ReadOnly) != kCVReturnSuccess) {
        fprintf(stderr, "Unexpected %s pixel buffer %08x %zux%zu\n", profile, format,
                CVPixelBufferGetWidth(image), CVPixelBufferGetHeight(image));
        exit(1);
    }
    const uint8_t *row = bgra ? CVPixelBufferGetBaseAddress(image) : CVPixelBufferGetBaseAddressOfPlane(image, 0);
    size_t stride = bgra ? CVPixelBufferGetBytesPerRow(image) : CVPixelBufferGetBytesPerRowOfPlane(image, 0);
    bool color;
    if (bgra) {
        const uint8_t *sample = row + (captions == GraphicsBar ? 96 * 4 : 0);
        int b = sample[0], g = sample[1], r = sample[2], a = sample[3];
        color = abs(a - 128) <= 1 && (green
            ? abs(g - a) <= 2 && b < 3 && r < 3
            : abs(b - a) <= 2 && abs(r - a) <= 2 && g < 3);
    } else {
        const uint8_t *uv = CVPixelBufferGetBaseAddressOfPlane(image, 1);
        if (captions == GraphicsBar) uv += 96 * (ten ? 2 : 1);
        int u = ten ? uv[1] : uv[0], v = ten ? uv[3] : uv[1];
        color = green ? u < 96 && v < 96 : u > 160 && v > 160;
    }
    uint8_t luma[108][192];
    unsigned white = 0, upper = 0;
    for (int y = 0; y < 108; y++, row += stride) {
        for (int x = 0; x < 192; x++) {
            if (bgra) {
                const uint8_t *p = row + 4 * x;
                luma[y][x] = (19 * p[0] + 183 * p[1] + 54 * p[2]) >> 8;
            } else {
                luma[y][x] = row[ten ? 2 * x + 1 : x];
            }
            if (luma[y][x] > 210) {
                white++;
                if (y < 54) upper++;
            }
        }
    }
    CGSize size = CVImageBufferGetDisplaySize(image);
    CVPixelBufferUnlockBaseAddress(image, kCVPixelBufferLock_ReadOnly);
    if (!color || (captions == ClearFrame ? white != 0 : white < 8)) return false;
    if (captions == UpperVector || captions == LowerGraphic || captions == BothCaptions) {
        unsigned lower = white - upper;
        if (captions == LowerGraphic ? upper != 0 : upper < 100) return false;
        if (captions == UpperVector ? lower != 0 : lower < 100) return false;
        if (captions == LowerGraphic) memcpy(isolated, luma, sizeof(isolated));
    }
    if (captions >= OverlappingGraphics && !verify_graphics(luma, captions)) return false;
    if (size.height <= 0 || fabs(size.width / size.height - 256.0 / 108.0) > 0.02) {
        fprintf(stderr, "Lost anamorphic pixel aspect ratio: %.2fx%.2f\n", size.width, size.height);
        exit(1);
    }
    CFStringRef key = bgra ? kCVImageBufferAlphaChannelModeKey : kCVImageBufferYCbCrMatrixKey;
    CFStringRef expected = bgra ? kCVImageBufferAlphaChannelMode_PremultipliedAlpha : kCVImageBufferYCbCrMatrix_ITU_R_709_2;
    CFTypeRef tag = CVBufferCopyAttachment(image, key, NULL);
    if (!tag || !CFEqual(tag, expected)) {
        fprintf(stderr, "Lost pixel metadata on %s\n", step);
        exit(1);
    }
    CFRelease(tag);
    NSString *path = [NSString stringWithFormat:@"%s-%s.pgm", profile, step];
    FILE *file = fopen(path.fileSystemRepresentation, "wb");
    if (!file || fprintf(file, "P5\n192 108\n255\n") < 0 ||
        fwrite(luma, sizeof(luma), 1, file) != 1 || fclose(file)) exit(1);
    printf("%s %s decoder=%s pixelFormat=%08x display=%.0fx%.0f white=%u upper=%u lower=%u clock=%.3f\n",
           profile, step, property("hwdec-current").UTF8String, format, size.width, size.height,
           white, upper, white - upper, CMTimeGetSeconds(CMTimebaseGetTime(clockBase)));
    return true;
}

static void expectFrame(const char *step, double target, enum Captions captions)
{
    waitFor(step, ^bool {
        if (![property("current-vo") isEqualToString:@"avsamplebuffer"] ||
            CMTimebaseGetRate(clockBase) != 0 ||
            fabs(CMTimeGetSeconds(CMTimebaseGetTime(clockBase)) - target) >= 0.13) return false;
        CVPixelBufferRef image = [layer.sampleBufferRenderer copyDisplayedPixelBuffer];
        bool matches = inspect(image, step, target < 6, captions);
        if (image) CVPixelBufferRelease(image);
        return matches;
    });
}

int main(int argc, char **argv)
{
    @autoreleasepool {
        if (argc != 4) return 2;
        profile = argv[2];
        [NSApplication sharedApplication];
        NSWindow *window = [[NSWindow alloc] initWithContentRect:NSMakeRect(0, 0, 512, 216)
            styleMask:NSWindowStyleMaskBorderless backing:NSBackingStoreBuffered defer:NO];
        window.contentView.wantsLayer = YES;
        layer = [AVSampleBufferDisplayLayer layer];
        layer.frame = window.contentView.bounds;
        if (CMTimebaseCreateWithSourceClock(NULL, CMClockGetHostTimeClock(), &clockBase) != noErr ||
            CMTimebaseSetRate(clockBase, 0) != noErr) return 1;
        layer.controlTimebase = clockBase;
        [window.contentView.layer addSublayer:layer];
        [window orderFront:nil];

        player = mpv_create();
        if (!player) return 1;
        const char *options[][2] = {
            {"config", "no"}, {"vo", "null"}, {"ao", "null"}, {"hwdec", argv[3]},
            {"pause", "yes"}, {"keep-open", "yes"}, {"aid", "1"}, {"sid", "1"},
            {"sub-font-size", "96"}, {"osd-level", "0"}, {"secondary-sid", "no"},
            {"secondary-sub-ass-override", "no"},
        };
        for (size_t i = 0; i < sizeof(options) / sizeof(*options); i++)
            mpvOK(mpv_set_option_string(player, options[i][0], options[i][1]), options[i][0]);
        mpvOK(mpv_initialize(player), "initialize");
        mpvOK(mpv_request_log_messages(player, "debug"), "logging");
        if (![property("avsamplebuffer-input") isEqualToString:@"no"]) return 1;
        mpvOK(mpv_command(player, (const char *[]){ "loadfile", argv[1], NULL }), "loadfile");
        waitFor("initial output", ^bool {
            return loads == 1 && [property("current-vo") isEqualToString:@"null"] &&
                [property("avsamplebuffer-input") isEqualToString:@"yes"];
        });

        char pointer[32];
        snprintf(pointer, sizeof(pointer), "%lld", (long long)(intptr_t)(__bridge void *)layer);
        set("vo-avsamplebuffer-layer", pointer);
        set("vo", "avsamplebuffer");
        expectFrame("initial", 0, ClearFrame);
        mpvOK(mpv_command(player, (const char *[]){ "seek", "2.5", "absolute+exact", NULL }), "seek");
        expectFrame("captions", 2.5, TextCaption);
        CVPixelBufferRef retained = [layer.sampleBufferRenderer copyDisplayedPixelBuffer];
        set("sub-visibility", "no");
        expectFrame("hidden", 2.5, ClearFrame);
        set("sub-visibility", "yes");
        expectFrame("restored", 2.5, TextCaption);
        // Exercise the system sample layer directly, without depending on
        // the application exposing a secondary track selector. Test both
        // orders so a stripped ASS drawing or a relocated PGS bitmap fails.
        bool vectorSecond = !strcmp(profile, "ffv1-bgra") || !strcmp(profile, "h264");
        set("sid", vectorSecond ? "3" : "2");
        set("secondary-sid", vectorSecond ? "2" : "3");
        mpvOK(mpv_command(player, (const char *[]){ "seek", "0.125", "absolute+exact", NULL }), "seek dual");
        expectFrame("ass-pgs", 0.125, BothCaptions);
        if (property("sid").intValue != (vectorSecond ? 3 : 2) ||
            property("secondary-sid").intValue != (vectorSecond ? 2 : 3)) return 1;
        CVPixelBufferRef pair = [layer.sampleBufferRenderer copyDisplayedPixelBuffer];
        set("secondary-sub-visibility", "no");
        expectFrame("primary-only", 0.125, vectorSecond ? LowerGraphic : UpperVector);
        set("sub-visibility", "no");
        expectFrame("both-hidden", 0.125, ClearFrame);
        set("secondary-sub-visibility", "yes");
        expectFrame("secondary-only", 0.125, vectorSecond ? UpperVector : LowerGraphic);
        set("sub-visibility", "yes");
        expectFrame("pair-restored", 0.125, BothCaptions);
        set("sub-layout", "original");
        set(vectorSecond ? "secondary-sid" : "sid", "4");
        mpvOK(mpv_command(player, (const char *[]){ "seek", "0.125", "absolute+exact", NULL }), "seek PGS pair");
        waitFor("author overlap", ^bool { return [property("sub-layout-collision") isEqualToString:@"yes"]; });
        expectFrame("pgs-overlap", 0.125, OverlappingGraphics);
        // A single visible rectangle is not proof that the two independent
        // streams survived the seek. Inspect each decoder on the paused frame.
        const char *visibility[] = {"sub-visibility", "secondary-sub-visibility"};
        for (int i = 0; i < 2; i++) {
            set(visibility[0], "no");
            set(visibility[1], "no");
            expectFrame(i ? "pgs-clear-secondary" : "pgs-clear-primary", 0.125, ClearFrame);
            set(visibility[i], "yes");
            expectFrame(i ? "pgs-secondary" : "pgs-primary", 0.125, OverlappingGraphics);
            waitFor("isolated PGS", ^bool {
                return [property("sub-layout-collision") isEqualToString:@"no"] &&
                    [property("sub-layout-rows") isEqualToString:@"0"];
            });
            set(visibility[1 - i], "yes");
            waitFor("restored PGS overlap", ^bool {
                return [property("sub-layout-collision") isEqualToString:@"yes"] &&
                    property("sub-layout-rows").intValue != 0;
            });
        }
        // Queue rapid changes without waiting for AVFoundation between edits.
        // A paused renderer must deliver the last redraw even without a seek.
        for (int round = 0; round < 4; round++) {
            for (int edit = 0; edit < 6; edit++) {
                set(visibility[edit % 2], edit % 4 < 2 ? "no" : "yes");
            }
            expectFrame("pgs-burst-clear", 0.125, ClearFrame);
            if (![property("sub-layout-collision") isEqualToString:@"no"]) return 1;
            set(visibility[round % 2], "yes");
            set(visibility[1 - round % 2], "yes");
            waitFor("PGS after burst", ^bool {
                return [property("sub-layout-collision") isEqualToString:@"yes"];
            });
            expectFrame("pgs-burst-restored", 0.125, OverlappingGraphics);
        }
        // Replace either track and immediately seek before its refresh has
        // necessarily reached the old queue cursor. The other PGS track must
        // receive the complete display, including the first packet at zero.
        const char *replaced = vectorSecond ? "secondary-sid" : "sid";
        for (int round = 0; round < 3; round++) {
            set(replaced, "2");
            mpvOK(mpv_command(player, (const char *[]){ "seek", "1.25", "absolute+exact", NULL }), "seek mixed pair");
            expectFrame("switch-mixed", 1.25, BothCaptions);
            set(replaced, "4");
            mpvOK(mpv_command(player, (const char *[]){ "seek", "0.125", "absolute+exact", NULL }), "seek graphic pair");
            waitFor("both PGS displays after refresh", ^bool {
                return [property("sub-layout-collision") isEqualToString:@"yes"] &&
                    property("sub-start").length && property("secondary-sub-start").length &&
                    fabs(property("time-pos").doubleValue - 0.125) < 0.01;
            });
            expectFrame("switch-pgs", 0.125, OverlappingGraphics);
        }
        set("sub-layout", "auto");
        expectFrame("pgs-auto", 0.125, StackedGraphics);
        if (![property("sub-layout-collision") isEqualToString:@"no"]) return 1;
        set("sub-layout", "split");
        expectFrame("pgs-split", 0.125, SplitGraphics);
        set("sub-layout", "bar");
        expectFrame("pgs-bar", 0.125, GraphicsBar);
        set("sub-layout", "auto");
        expectFrame("pgs-restored", 0.125, StackedGraphics);
        if (property("sid").intValue != (vectorSecond ? 3 : 4) ||
            property("secondary-sid").intValue != (vectorSecond ? 4 : 3)) return 1;
        set("secondary-sid", "no");
        expectFrame("pgs-detached", 0.125, LowerGraphic);
        set("sid", "1");
        mpvOK(mpv_command(player, (const char *[]){ "seek", "8", "absolute+exact", NULL }), "seek");
        expectFrame("seek", 8, ClearFrame);
        if (!inspect(retained, "retained", true, TextCaption) || !inspect(pair, "retained-pair", true, BothCaptions)) {
            fprintf(stderr, "An outstanding captioned sample was overwritten\n");
            return 1;
        }
        CVPixelBufferRelease(retained);
        CVPixelBufferRelease(pair);
        set("speed", "1.5");
        set("pause", "no");
        waitFor("playback", ^bool {
            return CMTimebaseGetRate(clockBase) == 1.5 &&
                CMTimeGetSeconds(CMTimebaseGetTime(clockBase)) > 8.3 &&
                property("time-pos").doubleValue > 8.3;
        });
        set("pause", "yes");
        waitFor("pause", ^bool { return CMTimebaseGetRate(clockBase) == 0; });
        checkRetiringPicture(window.contentView);
        set("vo", "null");
        set("vo-avsamplebuffer-layer", "0");
        waitFor("output removal", ^bool {
            CVPixelBufferRef image = [layer.sampleBufferRenderer copyDisplayedPixelBuffer];
            if (image) CVPixelBufferRelease(image);
            return !image && [property("current-vo") isEqualToString:@"null"] &&
                [property("aid") isEqualToString:@"1"] && [property("sid") isEqualToString:@"1"] &&
                [property("current-ao") isEqualToString:@"null"] && property("time-pos").doubleValue > 8;
        });
        if (loads != 1) return 1;
        printf("%s passed speed=1.5 loads=%u aid=1 sid=1\n", profile, loads);
        mpv_terminate_destroy(player);
        [window orderOut:nil];
        [layer removeFromSuperlayer];
        layer.controlTimebase = NULL;
        CFRelease(clockBase);
    }
    return 0;
}
