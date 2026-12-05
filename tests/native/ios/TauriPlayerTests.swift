import XCTest

final class TauriPlayerTests: XCTestCase {
    @MainActor
    func testReactTransportWithAFileFromDocuments() throws {
        continueAfterFailure = false
        let app = XCUIApplication(bundleIdentifier: "dev.mediamanager.client")
        if app.state != .runningForeground { app.activate() }
        let open = app.buttons["Open file"]
        XCTAssertTrue(open.waitForExistence(timeout: 20), app.debugDescription)
        open.tap()
        movieCell(in: app, folderName: "MediaManager").tap()
        let pause = app.buttons["Pause"]
        XCTAssertTrue(pause.waitForExistence(timeout: 15), app.debugDescription)
        app.windows.firstMatch.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5)).tap()
        pause.tap()
        XCTAssertTrue(app.buttons["Play"].waitForExistence(timeout: 8), app.debugDescription)
        try waitForPixel("Tauri document frame") { $0[1] > 170 && max($0[0], $0[2]) < 65 }
        let slider = app.sliders["Seek"]
        XCTAssertTrue(slider.waitForExistence(timeout: 5), app.debugDescription)
        // WebKit exposes the HTML range as a slider without UIKit scrubber endpoint attributes.
        slider.coordinate(withNormalizedOffset: CGVector(dx: 0.75, dy: 0.5)).tap()
        try waitForPixel("Tauri paused seek") { min($0[0], $0[2]) > 160 && $0[1] < 65 }
        slider.coordinate(withNormalizedOffset: CGVector(dx: 0.25, dy: 0.5)).tap()
        try waitForPixel("Tauri backward seek") { $0[1] > 170 && max($0[0], $0[2]) < 65 }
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
