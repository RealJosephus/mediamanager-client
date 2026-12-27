#import <AppKit/AppKit.h>
#import <AVFoundation/AVFoundation.h>
#import <QuartzCore/QuartzCore.h>
#include <math.h>
#include <stdbool.h>
#include <mpv/client.h>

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
            NSLog(@"%s failed. vo=%@ decoder=%@ time=%@ clock=%.3f rate=%.3f error=%@", action,
                  property("current-vo"), property("hwdec-current"), property("time-pos"),
                  CMTimeGetSeconds(CMTimebaseGetTime(clockBase)), CMTimebaseGetRate(clockBase),
                  layer.sampleBufferRenderer.error);
            exit(1);
        }
        if (done()) return;
        [NSRunLoop.currentRunLoop runUntilDate:[NSDate dateWithTimeIntervalSinceNow:0.01]];
    }
}

static void set(const char *name, const char *value)
{
    mpvOK(mpv_command(player, (const char *[]){ "set", name, value, NULL }), name);
}

enum Captions { ClearFrame, TextCaption, UpperVector, LowerGraphic, BothCaptions };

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
        int b = row[0], g = row[1], r = row[2], a = row[3];
        color = abs(a - 128) <= 1 && (green
            ? abs(g - a) <= 2 && b < 3 && r < 3
            : abs(b - a) <= 2 && abs(r - a) <= 2 && g < 3);
    } else {
        const uint8_t *uv = CVPixelBufferGetBaseAddressOfPlane(image, 1);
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
    }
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
        mpvOK(mpv_request_log_messages(player, "info"), "logging");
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
        set("secondary-sid", "no");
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
