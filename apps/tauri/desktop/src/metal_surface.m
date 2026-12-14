#import <AppKit/AppKit.h>
#import <UniformTypeIdentifiers/UniformTypeIdentifiers.h>
#import <Metal/Metal.h>
#import <QuartzCore/CAMetalLayer.h>
#include <string.h>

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
    MMVideoView *video = [[MMVideoView alloc] initWithFrame:container.bounds];
    video.autoresizingMask = NSViewWidthSizable | NSViewHeightSizable;
    video.wantsLayer = YES;
    [container addSubview:video positioned:NSWindowBelow relativeTo:nil];
    return (__bridge_retained void *)video;
}

void *mm_metal_layer(void *view) {
    return (__bridge void *)((__bridge NSView *)view).layer;
}

void mm_metal_destroy(void *view) {
    NSView *video = (__bridge_transfer NSView *)view;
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
