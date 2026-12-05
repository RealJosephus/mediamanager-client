import CoreImage
import XCTest

final class FocusTests: XCTestCase {
    @MainActor
    private func focused(_ label: String) -> XCUIElement {
        app.descendants(matching: .any).matching(NSPredicate(format: "label == %@ AND hasFocus == YES", label)).firstMatch
    }

    @MainActor private lazy var app = XCUIApplication(bundleIdentifier: "dev.mediamanager.tv")

    @MainActor
    private func centerPixel(_ expected: [Int], name: String) throws -> [UInt8] {
        let deadline = Date().addingTimeInterval(12)
        let context = CIContext()
        var pixel = [UInt8](repeating: 0, count: 4)
        repeat {
            let image = try XCTUnwrap(XCUIScreen.main.screenshot().image.cgImage)
            let center = CGRect(x: CGFloat(image.width / 2), y: CGFloat(image.height / 2), width: 1, height: 1)
            pixel.withUnsafeMutableBytes {
                context.render(CIImage(cgImage: image), toBitmap: $0.baseAddress!, rowBytes: 4,
                               bounds: center, format: .RGBA8, colorSpace: CGColorSpace(name: CGColorSpace.sRGB))
            }
            if zip(pixel, expected).allSatisfy({ abs(Int($0.0) - $0.1) <= 8 }) { break }
            RunLoop.current.run(until: Date().addingTimeInterval(0.1))
        } while Date() < deadline
        XCTAssertTrue(zip(pixel, expected).allSatisfy { abs(Int($0.0) - $0.1) <= 8 }, "\(name) \(pixel)")
        return pixel
    }

    @MainActor
    func testRemoteNavigatesRecycledPhotosAndRestoresFocus() throws {
        continueAfterFailure = false
        app.launch()
        let remote = XCUIRemote.shared
        XCTAssertTrue(focused("Photo 001.png").waitForExistence(timeout: 45), app.debugDescription)
        remote.press(.right)
        XCTAssertTrue(focused("Photo 002.png").waitForExistence(timeout: 5))
        for _ in 0..<18 { remote.press(.down) }
        let cell = app.descendants(matching: .any).matching(NSPredicate(format: "hasFocus == YES AND label BEGINSWITH 'Photo '")).firstMatch
        XCTAssertTrue(cell.waitForExistence(timeout: 10), app.debugDescription)
        let name = cell.label
        let index = try XCTUnwrap(Int(name.dropFirst(6).prefix(3)))
        XCTAssertGreaterThan(index, 48)
        XCTAssertEqual(index % 4, 2)
        remote.press(.select)
        XCTAssertTrue(focused("Back to photos").waitForExistence(timeout: 10), app.debugDescription)
        let expected = [17, 29, 47].map { 35 + (index * $0) % 181 }
        let pixel = try centerPixel(expected, name: name)
        remote.press(.menu)
        XCTAssertTrue(app.wait(for: .runningForeground, timeout: 5))
        XCTAssertTrue(focused(name).waitForExistence(timeout: 10), app.debugDescription)
        remote.press(.left)
        XCTAssertTrue(focused(String(format: "Photo %03d.png", index - 1)).waitForExistence(timeout: 5))
        remote.press(.up)
        XCTAssertTrue(focused(String(format: "Photo %03d.png", index - 5)).waitForExistence(timeout: 5))
        print("Restored \(name) after reading the center pixel \(pixel)")
        remote.press(.menu)
        XCTAssertTrue(app.wait(for: .runningBackground, timeout: 5)
                      || app.wait(for: .runningBackgroundSuspended, timeout: 5))
    }

    @MainActor
    func testRemotePausesSeeksAndClosesMetalPlayback() throws {
        continueAfterFailure = false
        app.launch()
        let remote = XCUIRemote.shared
        XCTAssertTrue(focused("Photo 001.png").waitForExistence(timeout: 45), app.debugDescription)
        remote.press(.up)
        let header = app.buttons.matching(NSPredicate(format: "hasFocus == YES AND label IN %@", ["Videos", "Add photo"])).firstMatch
        XCTAssertTrue(header.waitForExistence(timeout: 5), app.debugDescription)
        if header.label == "Add photo" { remote.press(.left) }
        XCTAssertTrue(focused("Videos").waitForExistence(timeout: 5), app.debugDescription)
        remote.press(.select)
        let title = "Television colors.mkv"
        XCTAssertTrue(focused(title).waitForExistence(timeout: 10), app.debugDescription)
        remote.press(.select)
        XCTAssertTrue(focused("Pause").waitForExistence(timeout: 15), app.debugDescription)
        remote.press(.select)
        XCTAssertTrue(focused("Play").waitForExistence(timeout: 5))
        let green = try centerPixel([0, 255, 0], name: "Paused video")
        remote.press(.right)
        XCTAssertTrue(focused("Back 30 s").waitForExistence(timeout: 5))
        remote.press(.right)
        XCTAssertTrue(focused("Forward 30 s").waitForExistence(timeout: 5))
        remote.press(.select)
        let magenta = try centerPixel([255, 0, 254], name: "Paused seek")
        remote.press(.right)
        XCTAssertTrue(focused("Statistics").waitForExistence(timeout: 5))
        remote.press(.select)
        let stats = app.staticTexts.matching(NSPredicate(format: "label CONTAINS 'gpu-next' AND label CONTAINS 'h264'")).firstMatch
        XCTAssertTrue(stats.waitForExistence(timeout: 5), app.debugDescription)
        print("Metal playback: \(green), paused seek: \(magenta), \(stats.label)")
        remote.press(.menu)
        XCTAssertTrue(app.wait(for: .runningForeground, timeout: 5))
        XCTAssertTrue(focused(title).waitForExistence(timeout: 10), app.debugDescription)
    }
}
