#import <WebKit/WebKit.h>

// The transparent shell is the first WKWebView in Wry's content view.
// Change sibling order without removing the page or changing first responder on close.
bool mm_page_behind_panel(WKWebView *view, bool behind) {
    NSView *parent = view.superview;
    if (!parent || parent != view.window.contentView) return false;
    for (NSView *panel in parent.subviews) {
        if (panel == view || panel.hidden || ![panel isKindOfClass:WKWebView.class]) continue;
        [parent addSubview:view positioned:behind ? NSWindowBelow : NSWindowAbove relativeTo:panel];
        if (behind) [view.window makeFirstResponder:panel];
        return true;
    }
    return false;
}

// Capture only the web content, including its current scroll position.
void mm_page_snapshot(WKWebView *view, void *context, void (*done)(void *, const void *, size_t)) {
    [view takeSnapshotWithConfiguration:nil completionHandler:^(NSImage *image, NSError *error) {
        NSData *bytes = nil;
        if (image && !error) {
            NSBitmapImageRep *bitmap = [NSBitmapImageRep imageRepWithData:image.TIFFRepresentation];
            bytes = [bitmap representationUsingType:NSBitmapImageFileTypePNG properties:@{}];
        }
        done(context, bytes.bytes, bytes.length);
    }];
}
