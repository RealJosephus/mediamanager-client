#import <AppKit/AppKit.h>
#import <UniformTypeIdentifiers/UniformTypeIdentifiers.h>
#import <Metal/Metal.h>
#import <QuartzCore/CAMetalLayer.h>
#include <string.h>

// Use a flipped clipping parent so scrolling moves the complete drawable
// behind the browser toolbar without rescaling its visible portion.
@interface MMVideoClip : NSView
@property(nonatomic) NSRect windowedFrame;
@property(nonatomic) NSRect screenFrame;
@property(nonatomic, weak) NSView *keyboardView;
@end

// Tao restores its original view when changing style masks. Wry has replaced
// it, so AppKit may leave keyboard events with the window. Never displace a
// field editor or another page that took focus.
static void restoreKeyboardView(NSWindow *window, NSView *target) {
    NSResponder *current = window.firstResponder;
    if (target.window == window && !target.isHiddenOrHasHiddenAncestor &&
        (!current || current == window || current == window.contentView)) {
        [window makeFirstResponder:target];
    }
}

@implementation MMVideoClip
- (BOOL)isFlipped { return YES; }
- (NSView *)hitTest:(NSPoint)point { return nil; }

- (void)enteredFullScreen:(NSNotification *)notification {
    NSWindow *window = notification.object;
    if (self.window == window) restoreKeyboardView(window, self.keyboardView);
}

- (void)restoreWindowFrame:(NSNotification *)notification {
    NSWindow *window = notification.object;
    NSRect frame = self.windowedFrame;
    NSRect screenFrame = self.screenFrame;
    __weak NSView *keyboardView = self.keyboardView;
    self.keyboardView = nil;
    self.windowedFrame = NSZeroRect;
    if (NSIsEmptyRect(frame)) return;
    // Tao temporarily gives the borderless player a title bar for toggleFullScreen:.
    // Let its delegate restore the style mask before restoring the original frame.
    dispatch_async(dispatch_get_main_queue(), ^{
        NSScreen *screen = window.screen;
        if (self.window != window || (window.styleMask & NSWindowStyleMaskFullScreen)) return;
        if (screen && !NSIsEmptyRect(screenFrame) && NSEqualRects(screen.frame, screenFrame) &&
            !(window.styleMask & NSWindowStyleMaskTitled) && !NSEqualSizes(window.frame.size, frame.size)) {
            [window setFrame:[window constrainFrameRect:frame toScreen:screen] display:YES];
        }
        restoreKeyboardView(window, keyboardView);
    });
}
@end

@interface MMVideoView : NSView
@end

@implementation MMVideoView
- (CALayer *)makeBackingLayer {
    CAMetalLayer *layer = [CAMetalLayer layer];
    layer.device = MTLCreateSystemDefaultDevice();
    layer.wantsExtendedDynamicRangeContent = YES;
    return layer;
}

- (void)updateDrawable {
    CAMetalLayer *layer = (CAMetalLayer *)self.layer;
    if (!layer || !self.window) return;
    NSSize size = [self convertSizeToBacking:self.bounds.size];
    if (size.width < 1 || size.height < 1) return;
    layer.contentsScale = self.window.backingScaleFactor;
    if (!CGSizeEqualToSize(layer.drawableSize, size)) layer.drawableSize = size;
}

- (void)setFrameSize:(NSSize)size {
    [super setFrameSize:size];
    [self updateDrawable];
}

- (void)viewDidMoveToWindow {
    [super viewDidMoveToWindow];
    [self updateDrawable];
}

- (void)viewDidChangeBackingProperties {
    [super viewDidChangeBackingProperties];
    [self updateDrawable];
}

- (NSView *)hitTest:(NSPoint)point { return nil; }
@end

void *mm_metal_create(void *parent) {
    NSView *container = (__bridge NSView *)parent;
    if (!container) return NULL;
    id<MTLDevice> device = MTLCreateSystemDefaultDevice();
    if (!device) return NULL;
    MMVideoClip *clip = [[MMVideoClip alloc] initWithFrame:container.bounds];
    clip.autoresizingMask = NSViewWidthSizable | NSViewHeightSizable;
    clip.wantsLayer = YES;
    clip.layer.masksToBounds = YES;
    MMVideoView *video = [[MMVideoView alloc] initWithFrame:clip.bounds];
    video.autoresizingMask = NSViewWidthSizable | NSViewHeightSizable;
    video.wantsLayer = YES;
    [clip addSubview:video];
    [container addSubview:clip positioned:NSWindowBelow relativeTo:nil];
    if (container.window) {
        [NSNotificationCenter.defaultCenter addObserver:clip selector:@selector(enteredFullScreen:)
            name:NSWindowDidEnterFullScreenNotification object:container.window];
        [NSNotificationCenter.defaultCenter addObserver:clip selector:@selector(restoreWindowFrame:)
            name:NSWindowDidExitFullScreenNotification object:container.window];
    }
    return (__bridge_retained void *)video;
}

void mm_metal_prepare_fullscreen(void *view) {
    NSView *video = (__bridge NSView *)view;
    MMVideoClip *clip = (MMVideoClip *)video.superview;
    NSWindow *window = clip.window;
    if (!window || (window.styleMask & (NSWindowStyleMaskFullScreen | NSWindowStyleMaskTitled))) return;
    clip.windowedFrame = window.frame;
    clip.screenFrame = window.screen.frame;
    NSResponder *current = window.firstResponder;
    clip.keyboardView = [current isKindOfClass:NSView.class] ? (NSView *)current : nil;
}

void *mm_metal_layer(void *view) {
    return (__bridge void *)((__bridge NSView *)view).layer;
}

void mm_metal_place(void *view, const int32_t *r) {
    NSView *video = (__bridge NSView *)view;
    NSView *clip = video.superview;
    NSView *parent = clip.superview;
    if (!parent) return;
    if (!r) {
        clip.autoresizingMask = video.autoresizingMask = NSViewWidthSizable | NSViewHeightSizable;
        clip.frame = parent.bounds;
        video.frame = clip.bounds;
        clip.hidden = NO;
        return;
    }
    clip.hidden = r[6] <= 0 || r[7] <= 0;
    if (clip.hidden) return;
    clip.autoresizingMask = parent.isFlipped ? NSViewMaxYMargin : NSViewMinYMargin;
    video.autoresizingMask = NSViewNotSizable;
    CGFloat top = r[1] + r[5];
    CGFloat y = parent.isFlipped ? top : NSHeight(parent.bounds) - top - r[7];
    clip.frame = NSMakeRect(r[0] + r[4], y, r[6], r[7]);
    video.frame = NSMakeRect(-r[4], -r[5], r[2], r[3]);
}

void mm_metal_destroy(void *view) {
    NSView *video = (__bridge_transfer NSView *)view;
    [NSNotificationCenter.defaultCenter removeObserver:video.superview name:NSWindowDidEnterFullScreenNotification object:nil];
    [NSNotificationCenter.defaultCenter removeObserver:video.superview name:NSWindowDidExitFullScreenNotification object:nil];
    [video.superview removeFromSuperview];
    [video removeFromSuperview];
}

char *mm_pick_file(bool audioOnly) {
    NSOpenPanel *panel = [NSOpenPanel openPanel];
    panel.title = @"Open media";
    panel.canChooseDirectories = NO;
    if (audioOnly) {
        if (@available(macOS 11.0, *)) {
            NSMutableArray<UTType *> *types = [NSMutableArray arrayWithObject:UTTypeAudio];
            for (NSString *ext in @[@"m4b", @"mka", @"dts", @"truehd", @"dsf", @"dff"]) {
                UTType *type = [UTType typeWithFilenameExtension:ext];
                if (type) [types addObject:type];
            }
            panel.allowedContentTypes = types;
        } else {
            panel.allowedFileTypes = @[@"public.audio", @"m4b", @"mka", @"dts", @"truehd", @"dsf", @"dff"];
        }
    }
    if ([panel runModal] != NSModalResponseOK || !panel.URL.fileSystemRepresentation) return NULL;
    return strdup(panel.URL.fileSystemRepresentation);
}
