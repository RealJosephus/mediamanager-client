#import <WebKit/WebKit.h>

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
