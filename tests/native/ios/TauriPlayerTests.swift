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
        let file = app.descendants(matching: .any).matching(NSPredicate(format: "label BEGINSWITH[c] 'MediaManager Colors'")).firstMatch
        XCTAssertTrue(file.waitForExistence(timeout: 15), app.debugDescription)
        file.tap()
        let pause = app.buttons["Pause"]
        XCTAssertTrue(pause.waitForExistence(timeout: 15), app.debugDescription)
        pause.tap()
        XCTAssertTrue(app.buttons["Play"].waitForExistence(timeout: 8), app.debugDescription)
        try waitForPixel("Tauri document frame") { $0[1] > 170 && max($0[0], $0[2]) < 65 }
        let slider = app.sliders["Seek"]
        XCTAssertTrue(slider.waitForExistence(timeout: 5), app.debugDescription)
        slider.adjust(toNormalizedSliderPosition: 0.75)
        try waitForPixel("Tauri paused seek") { min($0[0], $0[2]) > 160 && $0[1] < 65 }
        app.buttons["Enter immersive view"].tap()
        let exit = app.buttons["Exit immersive view"]
        XCTAssertTrue(exit.waitForExistence(timeout: 5), app.debugDescription)
        exit.tap()
        app.buttons["Stop playback"].tap()
        try waitForPixel("Tauri released document") { $0.prefix(3).allSatisfy { $0 < 24 } }
        XCTAssertFalse(app.buttons["Play"].exists)
        XCTAssertTrue(open.exists)
    }
}
