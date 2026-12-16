#import <AppKit/AppKit.h>
#import <Metal/Metal.h>
#import <QuartzCore/CAMetalLayer.h>
#import <WebKit/WebKit.h>
#include <assert.h>
#include <stdio.h>

void *mm_metal_create(void *parent);
void *mm_metal_layer(void *view);
void mm_metal_place(void *view, const int32_t *rect);
void mm_metal_destroy(void *view);

int main(void) {
    @autoreleasepool {
        [NSApplication sharedApplication];
        NSWindow *window = [[NSWindow alloc] initWithContentRect:NSMakeRect(0, 0, 320, 180)
            styleMask:NSWindowStyleMaskTitled | NSWindowStyleMaskResizable
            backing:NSBackingStoreBuffered defer:NO];
        NSView *parent = window.contentView;
        WKWebView *web = [[WKWebView alloc] initWithFrame:parent.bounds];
        web.autoresizingMask = NSViewWidthSizable | NSViewHeightSizable;
        [parent addSubview:web];
        __weak NSView *released;
        @autoreleasepool {
            void *handle = mm_metal_create((__bridge void *)parent);
            assert(handle);
            NSView *video = (__bridge NSView *)handle;
            released = video;
            CAMetalLayer *layer = (__bridge CAMetalLayer *)mm_metal_layer(handle);
            assert([layer isKindOfClass:CAMetalLayer.class] && layer.wantsExtendedDynamicRangeContent);
            NSView *clip = video.superview;
            assert(parent.subviews.count == 2 && parent.subviews.firstObject == clip && parent.subviews.lastObject == web);
            assert(clip.isFlipped && clip.layer.masksToBounds && clip.subviews.firstObject == video);
            [window orderFront:nil];
            for (NSValue *target in @[[NSValue valueWithSize:NSMakeSize(360, 240)],
                                      [NSValue valueWithSize:NSMakeSize(520, 284)]]) {
                [window setContentSize:target.sizeValue];
                [parent layoutSubtreeIfNeeded];
                assert(NSEqualRects(clip.frame, parent.bounds) && NSEqualRects(video.frame, clip.bounds));
                assert(NSEqualSizes(video.frame.size, target.sizeValue));
                assert(NSEqualSizes(layer.drawableSize, [video convertSizeToBacking:video.bounds.size]));
                assert(layer.contentsScale == window.backingScaleFactor);
                assert([video hitTest:NSMakePoint(10, 10)] == nil);
                NSView *hit = [parent hitTest:NSMakePoint(10, 10)];
                assert(hit == web || [hit isDescendantOf:web]);
            }
            // Scroll the picture behind the toolbar. Clipping must preserve the full drawable.
            const int32_t inlineRect[] = { 12, -32, 480, 270, 8, 64, 460, 206 };
            mm_metal_place(handle, inlineRect);
            CGFloat y = parent.isFlipped ? 32 : NSHeight(parent.bounds) - 32 - 206;
            assert(NSEqualRects(clip.frame, NSMakeRect(20, y, 460, 206)));
            assert(NSEqualRects(video.frame, NSMakeRect(-8, -64, 480, 270)));
            assert(NSEqualSizes(layer.drawableSize, [video convertSizeToBacking:video.bounds.size]));
            assert([clip hitTest:NSMakePoint(100, 100)] == nil);
            NSView *control = [parent hitTest:NSMakePoint(100, 100)];
            assert(control == web || [control isDescendantOf:web]);
            const int32_t offscreen[] = { 12, -300, 480, 270, 0, 0, 0, 0 };
            mm_metal_place(handle, offscreen);
            assert(clip.hidden);
            mm_metal_place(handle, NULL);
            assert(!clip.hidden && NSEqualRects(clip.frame, parent.bounds) && NSEqualRects(video.frame, clip.bounds));
            assert(NSEqualSizes(layer.drawableSize, [video convertSizeToBacking:video.bounds.size]));
            id<MTLDevice> device = layer.device;
            assert((device != nil) == (MTLCreateSystemDefaultDevice() != nil));
            printf("Metal device: %s; drawable %.0fx%.0f; scale %.2f; screen EDR headroom %.2f\n",
                device ? device.name.UTF8String : "unavailable", layer.drawableSize.width, layer.drawableSize.height,
                layer.contentsScale, window.screen.maximumExtendedDynamicRangeColorComponentValue);
            if (getenv("GITHUB_OUTPUT")) {
                FILE *output = fopen(getenv("GITHUB_OUTPUT"), "a");
                assert(output);
                fprintf(output, "metal=%s\n", device ? "true" : "false");
                fclose(output);
            }
            mm_metal_destroy(handle);
            assert(video.superview == nil && clip.superview == nil);
            assert(parent.subviews.count == 1 && parent.subviews.firstObject == web);
        }
        assert(released == nil);
        [window orderOut:nil];
    }
}
