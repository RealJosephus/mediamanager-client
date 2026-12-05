import CoreImage
import XCTest

final class SurfaceTests: XCTestCase {
    private let colors = CIContext()

    @MainActor
    private func waitForPixel(_ label: String, matching: ([UInt8]) -> Bool) throws {
        let deadline = Date().addingTimeInterval(10)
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
        app.buttons["Close"].tap()
        XCTAssertTrue(app.staticTexts["Detached"].waitForExistence(timeout: 5))
        try waitForPixel("Detached surface") { $0.prefix(3).allSatisfy { $0 < 24 } }
    }
}
