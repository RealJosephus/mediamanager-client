import CoreImage
import XCTest

extension FocusTests {
    @MainActor
    private func commentInk(_ color: [Int], present: Bool = true, horizontal: ClosedRange<Double> = 0.25...0.75,
                            controls: Bool = true, name: String) throws {
        let deadline = Date().addingTimeInterval(8), context = CIContext()
        repeat {
            let screenshot = XCUIScreen.main.screenshot()
            let image = try XCTUnwrap(screenshot.image.cgImage)
            let left = Int(Double(image.width) * horizontal.lowerBound)
            let width = Int(Double(image.width) * horizontal.upperBound) - left, row = image.height / 6
            let bottom = row * (controls ? 2 : 1), height = bottom - (controls && present ? row : 0)
            let band = CGRect(x: CGFloat(left), y: CGFloat(image.height - bottom),
                              width: CGFloat(width), height: CGFloat(height))
            var pixels = [UInt8](repeating: 0, count: 4 * width * height)
            pixels.withUnsafeMutableBytes {
                context.render(CIImage(cgImage: image), toBitmap: $0.baseAddress!, rowBytes: width * 4,
                               bounds: band, format: .RGBA8, colorSpace: CGColorSpace(name: CGColorSpace.sRGB))
            }
            var count = 0
            for i in stride(from: 0, to: pixels.count, by: 4) {
                if (0..<3).allSatisfy({ abs(Int(pixels[i + $0]) - color[$0]) < 35 }) { count += 1 }
                if count >= 20 { break }
            }
            if (count >= 20) == present {
                let evidence = XCTAttachment(screenshot: screenshot)
                evidence.name = name
                evidence.lifetime = .keepAlways
                add(evidence)
                return
            }
            RunLoop.current.run(until: Date().addingTimeInterval(0.1))
        } while Date() < deadline
        XCTFail(name)
    }

    @MainActor
    func exerciseLocalComments() throws {
        let red = [255, 0, 0], cyan = [0, 255, 255]
        try commentInk(red, present: false, name: "Comments default off")
        selectButton("Danmaku")
        selectButton("Show danmaku", type: .any)
        XCTAssertTrue(app.staticTexts["17 comments"].waitForExistence(timeout: 10), app.debugDescription)
        selectButton("Close")
        XCTAssertTrue(focused("Danmaku").waitForExistence(timeout: 5), app.debugDescription)
        try commentInk(red, name: "Paused opening comments")
        try commentInk(red, present: false, controls: false, name: "Clear of header")
        selectButton("Foreground mask · Off")
        selectButton("Apply foreground mask")
        XCTAssertTrue(app.buttons["Foreground mask · On"].waitForExistence(timeout: 35), app.debugDescription)
        try commentInk(red, name: "Paused with masking suspended")
        selectButton("Foreground mask · On")
        selectButton("Suspend masking while controls are visible", type: .any)
        selectButton("Exclude fixed comments from masking", type: .any)
        selectButton("Close")
        XCTAssertTrue(focused("Foreground mask · On").waitForExistence(timeout: 5), app.debugDescription)
        try commentInk(red, name: "Paused native mask")
        for _ in 0..<6 { selectButton("Forward 5 s") }
        // The first Metal inference can still be compiling when Select is delivered.
        // Require the decoded frame and playback clock before sampling the overlay.
        let advanced = app.staticTexts.matching(NSPredicate(format: "label MATCHES %@", #"0:3[0-9]"#)).firstMatch
        XCTAssertTrue(advanced.waitForExistence(timeout: 35), app.debugDescription)
        _ = try pixel([255, 0, 254], name: "Paused mask seek")
        try commentInk(cyan, name: "Comments after seek")
        XCTAssertTrue(app.buttons["Foreground mask · On"].exists, app.debugDescription)
        for _ in 0..<6 { selectButton("Back 5 s") }
        _ = try pixel([0, 255, 0], name: "Paused mask rewind")
        try commentInk(red, name: "Comments after rewind")
        selectButton("Foreground mask · On")
        selectButton("Suspend masking while controls are visible", type: .any)
        selectButton("Exclude fixed comments from masking", type: .any)
        selectButton("Off", type: .any)
        XCTAssertTrue(app.buttons["Foreground mask · Off"].waitForExistence(timeout: 8))
        selectButton("Back 5 s")
        XCTAssertTrue(app.staticTexts["0:00"].waitForExistence(timeout: 10), app.debugDescription)
        XCUIRemote.shared.press(.playPause)
        try commentInk([255, 255, 0], horizontal: 0.75...1, name: "Scrolling comment enters on the right")
        try commentInk([255, 255, 0], horizontal: 0...0.25, controls: false, name: "Scrolling comment reaches the left")
        XCUIRemote.shared.press(.playPause)
        XCTAssertTrue(app.buttons["Play"].waitForExistence(timeout: 5), app.debugDescription)
        // Cover the full eight-second crawl before exercising filters at the start.
        for _ in 0..<2 { selectButton("Back 5 s") }
        XCTAssertTrue(app.staticTexts["0:00"].waitForExistence(timeout: 10), app.debugDescription)
        selectButton("Danmaku")
        selectButton("Comment filters")
        selectButton("Comments later")
        selectButton("Comments earlier")
        selectButton("Position", type: .any)
        selectButton("Top", type: .any)
        selectButton("Add filter")
        XCTAssertTrue(app.staticTexts["2 comments"].waitForExistence(timeout: 10), app.debugDescription)
        selectButton("Back")
        XCTAssertTrue(focused("Comment filters").waitForExistence(timeout: 5), app.debugDescription)
        selectButton("Close")
        XCTAssertTrue(focused("Danmaku").waitForExistence(timeout: 5), app.debugDescription)
        XCTAssertTrue(app.buttons["Play"].exists, app.debugDescription)
        try commentInk(red, present: false, name: "Top comments filtered")
        selectButton("Danmaku")
        selectButton("Comment filters")
        selectButton("Remove filter")
        XCTAssertTrue(app.staticTexts["17 comments"].waitForExistence(timeout: 10), app.debugDescription)
        try exerciseRuleFiles()
        XCUIRemote.shared.press(.menu)
        XCTAssertTrue(focused("Comment filters").waitForExistence(timeout: 8), app.debugDescription)
        selectButton("Find comments online")
        selectButton("Comment service settings")
        XCUIRemote.shared.press(.menu)
        XCTAssertTrue(focused("Comment service settings").waitForExistence(timeout: 8), app.debugDescription)
        selectButton("Match this file")
        XCTAssertTrue(app.staticTexts["1 comment"].waitForExistence(timeout: 10), app.debugDescription)
        XCUIRemote.shared.press(.menu)
        XCTAssertTrue(focused("Find comments online").waitForExistence(timeout: 8), app.debugDescription)
        selectButton("Show danmaku", type: .any)
        selectButton("Close")
        XCTAssertTrue(focused("Danmaku").waitForExistence(timeout: 5), app.debugDescription)
        try commentInk(red, present: false, name: "Comments disabled")
        selectButton("Danmaku")
        selectButton("Show danmaku", type: .any)
        XCTAssertTrue(app.staticTexts["1 comment"].waitForExistence(timeout: 10), app.debugDescription)
        selectButton("Show danmaku", type: .any)
        selectButton("Close")
        selectButton("Play", activate: false)
    }
}
