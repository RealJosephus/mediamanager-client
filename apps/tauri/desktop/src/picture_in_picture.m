#import <AppKit/AppKit.h>
#import <AVFoundation/AVFoundation.h>
#import <AVKit/AVKit.h>
#import <objc/runtime.h>
#include <math.h>

// Each request gets a distinct display layer. Late system callbacks cannot
// control a replacement movie, even when it uses the same NSView.
typedef void (*MMEvent)(void *layer, uint32_t event, double value);
enum { MMStarted = 1, MMEnded, MMFailed, MMPlay, MMPause, MMSkip };
static char sessionKey;

API_AVAILABLE(macos(12.0))
@interface MMDesktopPicture : NSObject <AVPictureInPictureControllerDelegate, AVPictureInPictureSampleBufferPlaybackDelegate>
@property(nonatomic, weak) NSView *view;
@property(nonatomic, strong) AVSampleBufferDisplayLayer *layer;
@property(nonatomic, strong) AVPictureInPictureController *controller;
@property(nonatomic) MMEvent event;
@property(nonatomic) BOOL requested;
@property(nonatomic) BOOL started;
@property(nonatomic) BOOL paused;
@property(nonatomic) BOOL seekable;
@property(nonatomic) BOOL queriedTimeline;
@property(nonatomic) double duration;
- (void)checkReady;
- (void)failStart:(NSString *)reason;
- (void)close;
@end

@implementation MMDesktopPicture
- (void)close {
    AVPictureInPictureController *controller = self.controller;
    self.view = nil;
    self.controller = nil;
    controller.delegate = nil;
    [controller stopPictureInPicture];
    controller.contentSource = nil;
    [self.layer flushAndRemoveImage];
    [self.layer removeFromSuperlayer];
}

// AVKit may synchronously query the playback delegate from a property
// setter. Reads use snapshots. Mutations run after the player borrow ends.
- (void)send:(uint32_t)event forController:(AVPictureInPictureController *)controller
      value:(double)value completion:(void (^)(void))completion {
    dispatch_async(dispatch_get_main_queue(), ^{
        if (controller && self.controller == controller)
            self.event((__bridge void *)self.layer, event, value);
        if (completion) completion();
    });
}

- (AVQueuedSampleBufferRenderingStatus)renderingStatus {
    if (@available(macOS 14.0, *)) return self.layer.sampleBufferRenderer.status;
    return self.layer.status;
}

- (void)failStart:(NSString *)reason {
    NSView *view = self.view;
    if (!view || self.started || objc_getAssociatedObject(view, &sessionKey) != self) return;
    NSInteger visible = -1;
    if (@available(macOS 14.4, *)) visible = self.layer.readyForDisplay;
    NSLog(@"Picture in Picture %@ (renderer=%ld visible=%ld attached=%d timeline=%d possible=%d requested=%d)",
          reason, (long)self.renderingStatus, (long)visible, self.layer.superlayer != nil,
          self.queriedTimeline, self.controller.pictureInPicturePossible, self.requested);
    dispatch_async(dispatch_get_main_queue(), ^{
        if (self.view && !self.started && objc_getAssociatedObject(self.view, &sessionKey) == self)
            self.event((__bridge void *)self.layer, MMFailed, 0);
    });
}

- (void)checkReady {
    if (!self.view || self.requested) return;
    AVQueuedSampleBufferRenderingStatus status = self.renderingStatus;
    if (!self.view.window || status == AVQueuedSampleBufferRenderingStatusFailed) {
        [self failStart:@"lost video output"];
        return;
    }
    // mpv rebuilds the video chain asynchronously. Bind AVKit to an actual
    // format and timebase, even if a paused movie delivers only one frame.
    if (!self.controller && status == AVQueuedSampleBufferRenderingStatusRendering) {
        AVPictureInPictureControllerContentSource *source = [[AVPictureInPictureControllerContentSource alloc]
            initWithSampleBufferDisplayLayer:self.layer playbackDelegate:self];
        self.controller = [[AVPictureInPictureController alloc] initWithContentSource:source];
        if (!self.controller) { [self failStart:@"could not create controller"]; return; }
        self.controller.delegate = self;
        self.controller.requiresLinearPlayback = !self.seekable;
        [self.controller invalidatePlaybackState];
    }
    if (self.controller.pictureInPicturePossible) {
        self.requested = YES;
        [self.controller startPictureInPicture];
        return;
    }
    __weak MMDesktopPicture *weak = self;
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW, 50 * NSEC_PER_MSEC), dispatch_get_main_queue(), ^{
        [weak checkReady];
    });
}

- (void)pictureInPictureControllerDidStartPictureInPicture:(AVPictureInPictureController *)controller {
    if (controller != self.controller) return;
    self.started = YES;
    [self send:MMStarted forController:controller value:0 completion:nil];
}

- (void)pictureInPictureController:(AVPictureInPictureController *)controller
    failedToStartPictureInPictureWithError:(NSError *)error {
    if (controller == self.controller)
        [self failStart:[NSString stringWithFormat:@"failed (%@ %ld)", error.domain, (long)error.code]];
}

- (void)pictureInPictureControllerDidStopPictureInPicture:(AVPictureInPictureController *)controller {
    [self send:MMEnded forController:controller value:0 completion:nil];
}

- (void)pictureInPictureController:(AVPictureInPictureController *)controller
    restoreUserInterfaceForPictureInPictureStopWithCompletionHandler:(void (^)(BOOL))completion {
    NSWindow *window = controller == self.controller ? self.view.window : nil;
    if (window) {
        [window deminiaturize:nil];
        [window makeKeyAndOrderFront:nil];
        [NSApp activateIgnoringOtherApps:YES];
    }
    completion(window != nil);
}

- (BOOL)pictureInPictureControllerIsPlaybackPaused:(AVPictureInPictureController *)controller {
    return self.paused;
}

- (CMTimeRange)pictureInPictureControllerTimeRangeForPlayback:(AVPictureInPictureController *)controller {
    self.queriedTimeline = YES;
    if (self.duration <= 0) return CMTimeRangeMake(kCMTimeZero, kCMTimePositiveInfinity);
    return CMTimeRangeMake(kCMTimeZero, CMTimeMakeWithSeconds(self.duration, 1000000));
}

- (void)pictureInPictureController:(AVPictureInPictureController *)controller setPlaying:(BOOL)playing {
    [self send:playing ? MMPlay : MMPause forController:controller value:0 completion:nil];
}

- (void)pictureInPictureController:(AVPictureInPictureController *)controller
                   skipByInterval:(CMTime)interval completionHandler:(void (^)(void))completion {
    [self send:MMSkip forController:controller value:CMTimeGetSeconds(interval) completion:completion];
}

- (void)pictureInPictureController:(AVPictureInPictureController *)controller
         didTransitionToRenderSize:(CMVideoDimensions)size {}
@end

bool mm_pip_supported(void *view) {
    if (@available(macOS 12.0, *)) {
        NSView *video = (__bridge NSView *)view;
        return video.window && !video.hiddenOrHasHiddenAncestor && !NSIsEmptyRect(video.bounds)
            && [AVPictureInPictureController isPictureInPictureSupported];
    }
    return false;
}

void *mm_pip_prepare(void *view, double position, double duration, bool paused, bool seekable, MMEvent event) {
    if (@available(macOS 12.0, *)) {
        NSView *video = (__bridge NSView *)view;
        if (!mm_pip_supported(view) || objc_getAssociatedObject(video, &sessionKey)) return NULL;
        CMTimebaseRef clock = NULL;
        if (CMTimebaseCreateWithSourceClock(kCFAllocatorDefault, CMClockGetHostTimeClock(), &clock) != noErr) return NULL;
        OSStatus time = CMTimebaseSetTime(clock, CMTimeMakeWithSeconds(position, 1000000));
        OSStatus rate = CMTimebaseSetRate(clock, paused ? 0 : 1);
        if (time != noErr || rate != noErr) { CFRelease(clock); return NULL; }
        AVSampleBufferDisplayLayer *layer = [AVSampleBufferDisplayLayer layer];
        layer.controlTimebase = clock;
        CFRelease(clock);
        layer.videoGravity = AVLayerVideoGravityResizeAspect;
        layer.frame = video.layer.bounds;
        layer.autoresizingMask = kCALayerWidthSizable | kCALayerHeightSizable;
        [video.layer addSublayer:layer];
        MMDesktopPicture *session = [MMDesktopPicture new];
        session.view = video;
        session.layer = layer;
        session.event = event;
        session.duration = duration;
        session.paused = paused;
        session.seekable = seekable;
        objc_setAssociatedObject(video, &sessionKey, session, OBJC_ASSOCIATION_RETAIN_NONATOMIC);
        __weak MMDesktopPicture *weak = session;
        dispatch_async(dispatch_get_main_queue(), ^{ [weak checkReady]; });
        dispatch_after(dispatch_time(DISPATCH_TIME_NOW, 8 * NSEC_PER_SEC), dispatch_get_main_queue(), ^{
            [weak failStart:@"start timed out"];
        });
        return (__bridge void *)layer;
    }
    return NULL;
}

void mm_pip_update(void *view, double duration, bool paused, bool seekable) {
    if (@available(macOS 12.0, *)) {
        MMDesktopPicture *session = objc_getAssociatedObject((__bridge NSView *)view, &sessionKey);
        if (!session || (session.paused == paused && session.duration == duration && session.seekable == seekable)) return;
        session.paused = paused;
        session.duration = duration;
        session.seekable = seekable;
        session.controller.requiresLinearPlayback = !seekable;
        [session.controller invalidatePlaybackState];
    }
}

void mm_pip_close(void *view) {
    if (@available(macOS 12.0, *)) {
        NSView *video = (__bridge NSView *)view;
        MMDesktopPicture *session = objc_getAssociatedObject(video, &sessionKey);
        objc_setAssociatedObject(video, &sessionKey, nil, OBJC_ASSOCIATION_RETAIN_NONATOMIC);
        [session close];
    }
}
