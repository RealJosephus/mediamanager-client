#import <AppKit/AppKit.h>
#import <AVFoundation/AVFoundation.h>
#import <AVKit/AVKit.h>
#import <QuartzCore/QuartzCore.h>
#import <objc/runtime.h>
#include <dlfcn.h>
#include <math.h>

// Each request gets a distinct display layer. Late system callbacks cannot
// control a replacement movie, even when it uses the same NSView.
typedef void (*MMEvent)(void *layer, uint32_t event, double value);
enum { MMStarted = 1, MMEnded, MMFailed, MMPlay, MMPause, MMSkip, MMRefresh, MMPresenterStop };
static char sessionKey;

// Some macOS releases accept an AVKit sample source without ever consulting
// its playback delegate. Resolve the system view presenter only on that path.
// The private framework is optional and is never a launch dependency.
@protocol MMSystemPresenter <NSObject>
@property(nonatomic, weak) id delegate;
@property(nonatomic) BOOL playing;
@property(nonatomic) BOOL userCanResize;
@property(nonatomic) NSSize aspectRatio;
@property(nonatomic, weak) NSWindow *replacementWindow;
@property(nonatomic) NSRect replacementRect;
- (void)presentViewControllerAsPictureInPicture:(NSViewController *)content;
@end

static NSViewController<MMSystemPresenter> *systemPresenter(void) {
    static Class presenter;
    static dispatch_once_t once;
    dispatch_once(&once, ^{
        if (!dlopen("/System/Library/PrivateFrameworks/PIP.framework/PIP", RTLD_LOCAL | RTLD_LAZY)) return;
        Class type = NSClassFromString(@"PIPViewController");
        if (![type isSubclassOfClass:NSViewController.class]) return;
        SEL required[] = { @selector(setDelegate:), @selector(setPlaying:), @selector(setAspectRatio:),
            @selector(presentViewControllerAsPictureInPicture:), @selector(dismissViewController:) };
        for (size_t index = 0; index < sizeof(required) / sizeof(*required); ++index)
            if (![type instancesRespondToSelector:required[index]]) return;
        presenter = type;
    });
    return [[presenter alloc] init];
}

API_AVAILABLE(macos(12.0))
@interface MMDesktopPicture : NSObject <AVPictureInPictureControllerDelegate, AVPictureInPictureSampleBufferPlaybackDelegate>
@property(nonatomic, weak) NSView *view;
@property(nonatomic, strong) AVSampleBufferDisplayLayer *layer;
@property(nonatomic, strong) AVPictureInPictureController *controller;
@property(nonatomic, strong) NSViewController<MMSystemPresenter> *presenter;
@property(nonatomic, strong) NSViewController *content;
@property(nonatomic) NSTimeInterval boundAt;
@property(nonatomic) double aspect;
@property(nonatomic) BOOL dismissing;
@property(nonatomic) BOOL triedPresenter;
@property(nonatomic) MMEvent event;
@property(nonatomic) BOOL requested;
@property(nonatomic) BOOL started;
@property(nonatomic) BOOL paused;
@property(nonatomic) BOOL seekable;
@property(nonatomic) BOOL queriedTimeline;
@property(nonatomic) double duration;
- (void)checkReady;
- (void)watchPlayback;
- (void)failStart:(NSString *)reason;
- (void)close;
@end

@implementation MMDesktopPicture
- (void)prepareReturn {
    NSWindow *window = self.view.window;
    if (!window || ![self.presenter respondsToSelector:@selector(setReplacementRect:)]
        || ![self.presenter respondsToSelector:@selector(setReplacementWindow:)]) return;
    self.presenter.replacementWindow = window;
    self.presenter.replacementRect = [self.view convertRect:self.view.bounds toView:nil];
}

- (void)close {
    AVPictureInPictureController *controller = self.controller;
    NSViewController<MMSystemPresenter> *presenter = self.presenter;
    if (presenter) {
        presenter.delegate = nil;
        [self prepareReturn];
        self.presenter = nil;
        if (!self.dismissing) [presenter dismissViewController:self.content];
        [self.content.view removeFromSuperview];
        self.content = nil;
    }
    self.view = nil;
    self.controller = nil;
    controller.delegate = nil;
    [controller stopPictureInPicture];
    controller.contentSource = nil;
    if (@available(macOS 14.0, *))
        [self.layer.sampleBufferRenderer flushWithRemovalOfDisplayedImage:YES completionHandler:nil];
    else
        [self.layer flushAndRemoveImage];
    self.layer.controlTimebase = nil;
    [self.layer removeFromSuperlayer];
}

// AVKit may synchronously query the playback delegate from a property
// setter. Reads use snapshots. Mutations run after the player borrow ends.
- (void)send:(uint32_t)event forController:(id)controller
      value:(double)value completion:(void (^)(void))completion {
    dispatch_async(dispatch_get_main_queue(), ^{
        // A system dismissal may have begun after this callback was
        // queued. Only the explicit presenter Stop and final notification
        // can still mutate playback, never a delayed Play or Skip.
        if (controller && (self.controller == controller || self.presenter == controller)
            && (event == MMEnded || (self.started && (!self.dismissing || event == MMPresenterStop)))
            && (event != MMSkip || (self.seekable && isfinite(value))))
            self.event((__bridge void *)self.layer, event == MMPresenterStop ? MMPause : event, value);
        if (completion) completion();
    });
}

- (AVQueuedSampleBufferRenderingStatus)renderingStatus {
    if (@available(macOS 14.0, *)) return self.layer.sampleBufferRenderer.status;
    return self.layer.status;
}

// WKWebView can throttle its clock reads while only the system window
// is visible. End the picture on EOF even without another delegate action.
- (void)watchPlayback {
    __weak MMDesktopPicture *weak = self;
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW, NSEC_PER_SEC), dispatch_get_main_queue(), ^{
        MMDesktopPicture *owner = weak;
        NSView *view = owner.view;
        if (!view || objc_getAssociatedObject(view, &sessionKey) != owner) return;
        BOOL failed = !view.window || owner.renderingStatus == AVQueuedSampleBufferRenderingStatusFailed;
        owner.event((__bridge void *)owner.layer, failed ? MMFailed : MMRefresh, 0);
        if (owner.view == view && objc_getAssociatedObject(view, &sessionKey) == owner)
            [owner watchPlayback];
    });
}

- (void)failStart:(NSString *)reason {
    NSView *view = self.view;
    if (!view || self.started || objc_getAssociatedObject(view, &sessionKey) != self) return;
    NSInteger visible = -1;
    if (@available(macOS 14.4, *)) visible = self.layer.readyForDisplay;
    NSLog(@"Picture in Picture %@ (renderer=%ld visible=%ld attached=%d timeline=%d possible=%d requested=%d presenter=%d)",
          reason, (long)self.renderingStatus, (long)visible, self.layer.superlayer != nil,
          self.queriedTimeline, self.controller.pictureInPicturePossible, self.requested, self.presenter != nil);
    dispatch_async(dispatch_get_main_queue(), ^{
        if (self.view && !self.started && objc_getAssociatedObject(self.view, &sessionKey) == self)
            self.event((__bridge void *)self.layer, MMFailed, 0);
    });
}

- (void)updatePresenter {
    if (!self.presenter) return;
    self.presenter.playing = !self.paused;
    self.presenter.aspectRatio = self.aspect > 0 ? NSMakeSize(self.aspect * 720, 720) : self.view.bounds.size;
}

- (void)checkPresentation {
    if (!self.view || !self.presenter || self.dismissing || self.started) return;
    NSView *host = self.content.view;
    if ([host isDescendantOf:self.presenter.view] && host.superview && !NSIsEmptyRect(host.superview.bounds)) {
        host.autoresizingMask = NSViewWidthSizable | NSViewHeightSizable;
        host.frame = host.superview.bounds;
        self.started = YES;
        [self send:MMStarted forController:self.presenter value:0 completion:nil];
        return;
    }
    __weak MMDesktopPicture *weak = self;
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW, 50 * NSEC_PER_MSEC), dispatch_get_main_queue(), ^{
        [weak checkPresentation];
    });
}

- (BOOL)presentCurrentLayer {
    NSView *windowContent = self.view.window.contentView;
    if (!windowContent || NSIsEmptyRect(self.view.bounds)) return NO;
    NSViewController<MMSystemPresenter> *presenter = systemPresenter();
    if (!presenter) return NO;
    self.requested = YES;
    self.controller.delegate = nil;
    self.controller.contentSource = nil;
    self.controller = nil;
    self.presenter = presenter;
    presenter.delegate = self;
    if ([presenter respondsToSelector:@selector(setUserCanResize:)]) presenter.userCanResize = YES;
    [self updatePresenter];
    NSView *host = [[NSView alloc] initWithFrame:[self.view convertRect:self.view.bounds toView:windowContent]];
    host.wantsLayer = YES;
    host.layer.backgroundColor = NSColor.blackColor.CGColor;
    self.content = [[NSViewController alloc] init];
    self.content.view = host;
    [windowContent addSubview:host positioned:NSWindowAbove relativeTo:nil];
    // Reparent the existing renderer without flushing its only paused frame.
    [CATransaction begin];
    [CATransaction setDisableActions:YES];
    [self.layer removeFromSuperlayer];
    [host.layer addSublayer:self.layer];
    self.layer.frame = host.bounds;
    [CATransaction commit];
    NSLog(@"Picture in Picture using the macOS view presenter for the active sample layer");
    [presenter presentViewControllerAsPictureInPicture:self.content];
    [self checkPresentation];
    return YES;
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
        if (!self.controller) {
            if (![self presentCurrentLayer]) [self failStart:@"could not create controller"];
            return;
        }
        self.controller.delegate = self;
        self.boundAt = NSProcessInfo.processInfo.systemUptime;
        self.controller.requiresLinearPlayback = !self.seekable;
        [self.controller invalidatePlaybackState];
    }
    if (self.controller.pictureInPicturePossible) {
        self.requested = YES;
        [self.controller startPictureInPicture];
        return;
    }
    // If AVKit did ask for a timeline, its availability decision stands.
    if (self.controller && !self.queriedTimeline && !self.triedPresenter
        && NSProcessInfo.processInfo.systemUptime - self.boundAt >= 1.5) {
        self.triedPresenter = YES;
        if ([self presentCurrentLayer]) return;
    }
    __weak MMDesktopPicture *weak = self;
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW, 50 * NSEC_PER_MSEC), dispatch_get_main_queue(), ^{
        [weak checkReady];
    });
}

- (BOOL)pipShouldClose:(id)presenter {
    if (presenter == self.presenter) {
        self.dismissing = YES;
        [self prepareReturn];
        [self.view.window deminiaturize:nil];
        [self.view.window makeKeyAndOrderFront:nil];
    }
    return YES;
}

- (void)pipDidClose:(id)presenter {
    if (presenter != self.presenter) return;
    self.dismissing = YES;
    [self send:MMEnded forController:presenter value:0 completion:nil];
}

- (void)pipActionPlay:(id)presenter {
    [self send:MMPlay forController:presenter value:0 completion:nil];
}

- (void)pipActionPause:(id)presenter {
    [self send:MMPause forController:presenter value:0 completion:nil];
}

- (void)pipActionStop:(id)presenter {
    if (presenter != self.presenter) return;
    self.dismissing = YES;
    [self send:MMPresenterStop forController:presenter value:0 completion:nil];
}

- (void)pipAction:(id)presenter skipInterval:(NSTimeInterval)interval {
    if (self.seekable) [self send:MMSkip forController:presenter value:interval completion:nil];
}

- (void)pictureInPictureControllerDidStartPictureInPicture:(AVPictureInPictureController *)controller {
    if (controller != self.controller || self.dismissing) return;
    self.started = YES;
    [self send:MMStarted forController:controller value:0 completion:nil];
}

- (void)pictureInPictureController:(AVPictureInPictureController *)controller
    failedToStartPictureInPictureWithError:(NSError *)error {
    if (controller == self.controller)
        [self failStart:[NSString stringWithFormat:@"failed (%@ %ld)", error.domain, (long)error.code]];
}

- (void)pictureInPictureControllerWillStopPictureInPicture:(AVPictureInPictureController *)controller {
    if (controller == self.controller) self.dismissing = YES;
}

- (void)pictureInPictureControllerDidStopPictureInPicture:(AVPictureInPictureController *)controller {
    if (controller != self.controller) return;
    self.dismissing = YES;
    [self send:MMEnded forController:controller value:0 completion:nil];
}

- (void)pictureInPictureController:(AVPictureInPictureController *)controller
    restoreUserInterfaceForPictureInPictureStopWithCompletionHandler:(void (^)(BOOL))completion {
    NSWindow *window = controller == self.controller ? self.view.window : nil;
    if (window) {
        self.dismissing = YES;
        [window deminiaturize:nil];
        [window makeKeyAndOrderFront:nil];
        [NSApp activateIgnoringOtherApps:YES];
    }
    completion(window != nil);
}

- (BOOL)pictureInPictureControllerIsPlaybackPaused:(AVPictureInPictureController *)controller {
    if (!self.view || self.dismissing || self.presenter || (self.controller && self.controller != controller)) return YES;
    return self.paused;
}

- (CMTimeRange)pictureInPictureControllerTimeRangeForPlayback:(AVPictureInPictureController *)controller {
    if (!self.view || self.dismissing || self.presenter || (self.controller && self.controller != controller)) return kCMTimeRangeInvalid;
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

void *mm_pip_prepare(void *view, double position, double duration, double aspect, bool paused, bool seekable, MMEvent event) {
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
        session.aspect = aspect;
        session.paused = paused;
        session.seekable = seekable;
        objc_setAssociatedObject(video, &sessionKey, session, OBJC_ASSOCIATION_RETAIN_NONATOMIC);
        [session watchPlayback];
        __weak MMDesktopPicture *weak = session;
        dispatch_async(dispatch_get_main_queue(), ^{ [weak checkReady]; });
        dispatch_after(dispatch_time(DISPATCH_TIME_NOW, 8 * NSEC_PER_SEC), dispatch_get_main_queue(), ^{
            [weak failStart:@"start timed out"];
        });
        return (__bridge void *)layer;
    }
    return NULL;
}

void mm_pip_update(void *view, double duration, double aspect, bool paused, bool seekable) {
    if (@available(macOS 12.0, *)) {
        MMDesktopPicture *session = objc_getAssociatedObject((__bridge NSView *)view, &sessionKey);
        if (!session || (session.paused == paused && session.duration == duration && session.seekable == seekable
            && session.aspect == aspect)) return;
        session.paused = paused;
        session.duration = duration;
        session.aspect = aspect;
        session.seekable = seekable;
        [session updatePresenter];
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
