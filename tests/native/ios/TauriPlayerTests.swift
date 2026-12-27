import AVKit
import XCTest

final class TauriPlayerTests: XCTestCase {
    @MainActor
    func testReactTransportWithAFileFromDocuments() throws {
        continueAfterFailure = false
        let app = XCUIApplication(bundleIdentifier: "dev.mediamanager.client")
        if app.state != .runningForeground { app.activate() }
        let open = app.buttons["Open file"]
        waitForInitialControl(open, in: app)
        open.tap()
        selectMovie(in: app, folderName: "MediaManager")
        let pause = app.buttons["Pause"]
        XCTAssertTrue(pause.waitForExistence(timeout: 15), app.debugDescription)
        let sample = CGPoint(x: 0.15, y: 0.5)
        try waitForPixel("Tauri first decoded frame", at: sample) { $0[1] > 170 && max($0[0], $0[2]) < 65 }
        // WebKit can expose the faded controls to AX. A touch there first
        // wakes them. A separate picture tap would immediately hide them again.
        pause.tap()
        if !app.buttons["Play"].waitForExistence(timeout: 1), pause.exists {
            pause.tap()
        }
        XCTAssertTrue(app.buttons["Play"].waitForExistence(timeout: 8), app.debugDescription)
        try waitForPixel("Tauri document frame", at: sample) { $0[1] > 170 && max($0[0], $0[2]) < 65 }
        let web = app.webViews.firstMatch
        let elements = web.descendants(matching: .any)
        func control(_ label: String) -> XCUIElement {
            elements.matching(NSPredicate(format: "label == %@", label)).firstMatch
        }
        func tapControl(_ element: XCUIElement) {
            XCTAssertTrue(element.waitForExistence(timeout: 5), app.debugDescription)
            element.tap()
        }
        let settings = control("Playback settings")
        let tracks = control("Audio and subtitles")
        let directTracks = tracks.exists
        if !directTracks { tapControl(settings) }
        XCTAssertTrue(tracks.waitForExistence(timeout: 8), app.debugDescription)
        tracks.tap()
        let expand = web.buttons["Expand panel"].firstMatch
        if expand.exists { expand.tap() }
        // WebKit exposes these listbox triggers as AX elements of type Other.
        tapControl(control("Audio track Main · English"))
        tapControl(control("Commentary · French"))
        let frenchAudio = control("Audio track Commentary · French")
        XCTAssertTrue(frenchAudio.waitForExistence(timeout: 5), app.debugDescription)
        tapControl(elements.matching(NSPredicate(format: "label BEGINSWITH 'Subtitle track '")).firstMatch)
        tapControl(control("Right · French"))
        XCTAssertTrue(control("Subtitle track Right · French").waitForExistence(timeout: 5), app.debugDescription)
        tapControl(directTracks ? tracks : settings)
        XCTAssertTrue(frenchAudio.waitForNonExistence(timeout: 5), app.debugDescription)
        let viewport = web.frame, window = app.windows.firstMatch.frame
        let scale = min(viewport.width / 320, viewport.height / 180)
        let caption = CGPoint(x: (viewport.midX + 80 * scale - window.minX) / window.width,
                              y: (viewport.midY - 58 * scale - window.minY) / window.height)
        try waitForPixel("French subtitle on the paused Metal surface", at: caption) { $0[2] > 170 && max($0[0], $0[1]) < 65 }
        let picture = control("Picture in picture")
        if AVPictureInPictureController.isPictureInPictureSupported() {
            for expected in [true, false] {
                tapControl(picture)
                let changed = XCTNSPredicateExpectation(predicate: NSPredicate { _, _ in
                    guard picture.exists else { return false }
                    let active = picture.isSelected || (picture.value as? String) == "1" || (picture.value as? NSNumber)?.boolValue == true
                    return active == expected
                }, object: picture)
                XCTAssertEqual(XCTWaiter.wait(for: [changed], timeout: 12), .completed, app.debugDescription)
            }
            XCTAssertTrue(app.buttons["Play"].exists, app.debugDescription)
            try waitForPixel("Tauri restores the paused caption from Picture in Picture", at: caption) {
                $0[2] > 170 && max($0[0], $0[1]) < 65
            }
        } else {
            XCTAssertFalse(picture.exists, app.debugDescription)
        }
        if !directTracks { tapControl(settings) }
        tracks.tap()
        if expand.exists { expand.tap() }
        XCTAssertTrue(frenchAudio.waitForExistence(timeout: 5), app.debugDescription)
        tapControl(control("Subtitle track Right · French"))
        tapControl(control("Off"))
        let subtitlesOff = control("Subtitle track Off")
        XCTAssertTrue(subtitlesOff.waitForExistence(timeout: 5), app.debugDescription)
        tapControl(directTracks ? tracks : settings)
        XCTAssertTrue(subtitlesOff.waitForNonExistence(timeout: 5), app.debugDescription)
        try waitForPixel("Subtitle removed from the same frame", at: caption) { $0[1] > 170 && max($0[0], $0[2]) < 65 }
        let slider = app.sliders["Seek"]
        XCTAssertTrue(slider.waitForExistence(timeout: 5), app.debugDescription)
        // WebKit exposes the HTML range as a slider without UIKit scrubber endpoint attributes.
        slider.coordinate(withNormalizedOffset: CGVector(dx: 0.75, dy: 0.5)).tap()
        try waitForPixel("Tauri paused seek", at: sample) { min($0[0], $0[2]) > 160 && $0[1] < 65 }
        slider.coordinate(withNormalizedOffset: CGVector(dx: 0.25, dy: 0.5)).tap()
        try waitForPixel("Tauri backward seek", at: sample) { $0[1] > 170 && max($0[0], $0[2]) < 65 }
        XCTAssertTrue(app.buttons["Play"].exists)
        app.buttons["Enter immersive view"].tap()
        let exit = app.buttons["Exit immersive view"]
        XCTAssertTrue(exit.waitForExistence(timeout: 5), app.debugDescription)
        exit.tap()
        XCTAssertTrue(app.buttons["Enter immersive view"].waitForExistence(timeout: 5), app.debugDescription)
        let stop = app.buttons["Stop playback"]
        stop.tap()
        XCTAssertTrue(stop.waitForNonExistence(timeout: 8), app.debugDescription)
        try waitForPixel("Tauri released document") { $0.prefix(3).allSatisfy { $0 < 24 } }
        XCTAssertFalse(app.buttons["Play"].exists)
        XCTAssertTrue(open.exists)
    }
}
