import CoreImage
import XCTest

extension XCTestCase {
    @MainActor
    func selectTestDocument(in app: XCUIApplication, folderName: String) {
        guard app.buttons["Cancel"].waitForExistence(timeout: 10) else { XCTFail("Files did not open. " + app.debugDescription); return }
        let items = app.descendants(matching: .any)
        let file = items.matching(NSPredicate(format: "label BEGINSWITH[c] 'MediaManager Colors'")).firstMatch
        if !file.waitForExistence(timeout: 4) {
            // A WKWebView with the application title can carry exactly the same label as the Files folder.
            let folder = app.cells.containing(NSPredicate(format: "label ==[c] %@ OR label BEGINSWITH[c] %@",
                                                          folderName, folderName + ",")).firstMatch
            let folderCell = app.cells.matching(NSPredicate(format: "label ==[c] %@ OR label BEGINSWITH[c] %@",
                                                           folderName, folderName + ",")).firstMatch
            let target = folderCell.waitForExistence(timeout: 5) ? folderCell : folder
            guard target.waitForExistence(timeout: 5) else { XCTFail(app.debugDescription); return }
            target.tap()
        }
        guard file.waitForExistence(timeout: 10) else { XCTFail(app.debugDescription); return }
        file.tap()
    }

    @MainActor
    func waitForPixel(_ label: String, matching: ([UInt8]) -> Bool) throws {
        let deadline = Date().addingTimeInterval(10)
        let colors = CIContext()
        var pixel = [UInt8](repeating: 0, count: 4)
        repeat {
            let screen = try XCTUnwrap(XCUIScreen.main.screenshot().image.cgImage)
            let bounds = CGRect(x: CGFloat(screen.width / 2), y: CGFloat(screen.height / 2), width: 1, height: 1)
            pixel.withUnsafeMutableBytes {
                colors.render(CIImage(cgImage: screen), toBitmap: $0.baseAddress!, rowBytes: 4, bounds: bounds,
                              format: .RGBA8, colorSpace: CGColorSpace(name: CGColorSpace.sRGB))
            }
            if matching(pixel) { print("\(label): \(pixel)"); return }
            RunLoop.current.run(until: Date().addingTimeInterval(0.15))
        } while Date() < deadline
        XCTFail("\(label): expected frame not visible, last center pixel \(pixel)")
    }
}

final class SurfaceTests: XCTestCase {
    @MainActor
    func testSwitchSurfacesUnderTheWebView() throws {
        continueAfterFailure = false
        let app = XCUIApplication()
        XCUIDevice.shared.orientation = .portrait
        if app.state != .runningForeground { app.activate() }
        let metal = app.buttons["Metal"], sample = app.buttons["Sample"]
        XCTAssertTrue(metal.waitForExistence(timeout: 20), app.debugDescription)
        let green: ([UInt8]) -> Bool = { $0[1] > 170 && max($0[0], $0[2]) < 65 }
        let magenta: ([UInt8]) -> Bool = { min($0[0], $0[2]) > 160 && $0[1] < 65 }
        metal.tap()
        try waitForPixel("Metal drawable", matching: green)
        let geometry = app.staticTexts.matching(NSPredicate(format: "label BEGINSWITH 'Metal '")).firstMatch
        XCTAssertTrue(geometry.waitForExistence(timeout: 5))
        let portrait = geometry.label
#if MM_LIBMPV
        let blue: ([UInt8]) -> Bool = { $0[2] > 170 && max($0[0], $0[1]) < 65 }
        app.buttons["Seek video"].tap()
        try waitForPixel("Paused libmpv seek", matching: blue)
#endif
        sample.tap()
        try waitForPixel("Decoded AVC sample", matching: magenta)
        let clock = app.staticTexts.matching(NSPredicate(format: "label BEGINSWITH 'Sample 0.0s, PiP support'")).firstMatch
        XCTAssertTrue(clock.waitForExistence(timeout: 5), app.debugDescription)
        print(clock.label)
        XCUIDevice.shared.orientation = .landscapeLeft
        defer { XCUIDevice.shared.orientation = .portrait }
        let rotated = NSPredicate { _, _ in app.windows.firstMatch.frame.width > app.windows.firstMatch.frame.height }
        expectation(for: rotated, evaluatedWith: app)
        waitForExpectations(timeout: 10)
        try waitForPixel("Rotated paused sample", matching: magenta)
        metal.tap()
#if MM_LIBMPV
        try waitForPixel("Restored paused libmpv drawable", matching: blue)
#else
        try waitForPixel("Restored Metal drawable", matching: green)
#endif
        XCTAssertTrue(geometry.waitForExistence(timeout: 5))
        let dimensions: (String) -> [Int] = { $0.dropFirst(6).split(separator: "x").compactMap { Int($0) } }
        XCTAssertEqual(dimensions(portrait).count, 2)
        XCTAssertEqual(dimensions(geometry.label), Array(dimensions(portrait).reversed()))
#if MM_LIBMPV
        XCUIDevice.shared.orientation = .portrait
        let open = app.buttons["Open file"]
        open.tap()
        let cancel = app.buttons["Cancel"]
        XCTAssertTrue(cancel.waitForExistence(timeout: 12), app.debugDescription)
        cancel.tap()
        XCTAssertTrue(app.staticTexts["movie.mkv, paused true, width 128"].waitForExistence(timeout: 6), app.debugDescription)
        try waitForPixel("Cancelled picker retained the paused position", matching: blue)
        open.tap()
        selectTestDocument(in: app, folderName: "SurfaceHost")
        let picked = app.staticTexts.matching(NSPredicate(format: "label BEGINSWITH 'MediaManager Colors.mkv, paused'")).firstMatch
        XCTAssertTrue(picked.waitForExistence(timeout: 10), app.debugDescription)
        app.buttons["Pause video"].tap()
        app.buttons["Inspect video"].tap()
        XCTAssertTrue(app.staticTexts["MediaManager Colors.mkv, paused true, width 128"].waitForExistence(timeout: 6), app.debugDescription)
#endif
        app.buttons["Close"].tap()
        XCTAssertTrue(app.staticTexts["Detached"].waitForExistence(timeout: 5))
        try waitForPixel("Detached surface") { $0.prefix(3).allSatisfy { $0 < 24 } }
    }
}
