import AVKit
import CoreImage
import XCTest

extension XCTestCase {
    @MainActor
    func waitForInitialControl(_ button: XCUIElement, in app: XCUIApplication) {
        // The native window can be ready before WebKit has started its content process.
        let started = Date()
        XCTAssertTrue(button.waitForExistence(timeout: 60), app.debugDescription)
        print("First WebKit control appeared after \(Date().timeIntervalSince(started)) seconds")
    }

    @MainActor
    func movieCell(in app: XCUIApplication, folderName: String) -> XCUIElement {
        let files = app.cells.matching(NSPredicate(format: "label BEGINSWITH[c] 'MediaManager Colors' OR identifier BEGINSWITH[c] 'MediaManager Colors'"))
        let titledCell = app.cells.containing(.staticText, identifier: "MediaManager Colors.mkv").firstMatch
        // Files starts an out-of-process controller before restoring its last directory.
        // Share the lookup deadline so a cold service launch cannot consume a separate short timeout.
        let started = Date()
        let deadline = started.addingTimeInterval(60)
        let cancel = app.navigationBars.buttons["Cancel"]
        guard cancel.waitForExistence(timeout: deadline.timeIntervalSinceNow) else {
            XCTFail("The system document picker did not open. " + app.debugDescription)
            return files.firstMatch
        }
        print("Files picker appeared after \(Date().timeIntervalSince(started)) seconds")
        let folderLabel = NSPredicate(format: "label ==[c] %@ OR label BEGINSWITH[c] %@", folderName, folderName + ",")
        let folderCell = app.cells.matching(folderLabel).firstMatch
        let folderContents = app.cells.containing(folderLabel).firstMatch
        var enteredFolder = false
        var previousFrame: CGRect?
        while Date() < deadline {
            // A title can be hittable while Files is still arranging the actual cells.
            // Tap only a cell that stayed in place across two accessibility snapshots.
            let file = files.firstMatch.exists ? files.firstMatch : titledCell
            if file.exists && file.isHittable {
                let frame = file.frame
                if !frame.isEmpty && frame == previousFrame { return file }
                previousFrame = frame
            } else {
                previousFrame = nil
                if !enteredFolder {
                    let folder = folderCell.exists ? folderCell : folderContents
                    if folder.exists && folder.isHittable { folder.tap(); enteredFolder = true }
                }
            }
            RunLoop.current.run(until: Date().addingTimeInterval(0.15))
        }
        XCTFail("The movie did not appear in Files. " + app.debugDescription)
        return files.firstMatch
    }

    @MainActor
    func selectMovie(in app: XCUIApplication, folderName: String) {
        movieCell(in: app, folderName: folderName).tap()
        XCTAssertTrue(app.navigationBars.buttons["Cancel"].waitForNonExistence(timeout: 15),
                      "Files did not return the selected document. " + app.debugDescription)
    }

    @MainActor
    func screenPixel(at point: CGPoint, colors: CIContext) throws -> [UInt8] {
        let screen = try XCTUnwrap(XCUIScreen.main.screenshot().image.cgImage)
        let bounds = CGRect(x: floor(CGFloat(screen.width) * point.x), y: floor(CGFloat(screen.height) * (1 - point.y)),
                            width: 1, height: 1)
        var pixel = [UInt8](repeating: 0, count: 4)
        pixel.withUnsafeMutableBytes {
            colors.render(CIImage(cgImage: screen), toBitmap: $0.baseAddress!, rowBytes: 4, bounds: bounds,
                          format: .RGBA8, colorSpace: CGColorSpace(name: CGColorSpace.sRGB))
        }
        return pixel
    }

    @MainActor
    func waitForPixel(_ label: String, timeout: TimeInterval = 10, at point: CGPoint = CGPoint(x: 0.5, y: 0.5),
                      colors: CIContext = CIContext(),
                      matching: ([UInt8]) -> Bool) throws {
        let deadline = Date().addingTimeInterval(timeout)
        var pixel = [UInt8](repeating: 0, count: 4)
        repeat {
            pixel = try screenPixel(at: point, colors: colors)
            if matching(pixel) { print("\(label): \(pixel)"); return }
            RunLoop.current.run(until: Date().addingTimeInterval(0.15))
        } while Date() < deadline
        XCTFail("\(label): expected frame not visible at \(point), last pixel \(pixel)")
    }
}

final class SurfaceTests: XCTestCase {
    @MainActor
    func testAuthenticatedBrowserTransfers() {
        let app = XCUIApplication()
        app.launchArguments = ["--browser-transfers"]
        app.launch()
        defer { app.terminate() }
        let result = app.staticTexts.matching(NSPredicate(format: "label == %@ OR label BEGINSWITH %@",
            "Browser transfers verified", "Transfer failure ")).firstMatch
        XCTAssertTrue(result.waitForExistence(timeout: 75), app.debugDescription)
        XCTAssertEqual(result.label, "Browser transfers verified", app.debugDescription)
    }

#if MM_LIBMPV
    func testStopClockSurvivesASeekOrMissingSampleOnlyForTheCurrentDecoder() throws {
        var clock = PlaybackClock()
        var sample: [String: Any] = ["trackRevision": NSNumber(value: 4), "time": 23.625, "duration": 60.0,
                                     "paused": false, "ended": false, "levels": ["rate": 1.25]]
        clock.observe(sample)
        sample["time"] = 0.0
        sample["duration"] = 0.0
        sample["paused"] = true
        sample["buffering"] = true
        clock.observe(sample)
        sample["buffering"] = false
        sample["timeAvailable"] = false
        clock.observe(sample)
        clock.observe(["error": "media-video-output"])
        let last = try XCTUnwrap(clock.confirmed)
        XCTAssertEqual(last["time"] as? Double, 23.625)
        XCTAssertEqual(last["duration"] as? Double, 60.0)
        XCTAssertEqual(last["paused"] as? Bool, true)
        XCTAssertNil(last["levels"])
        sample["ended"] = true
        clock.observe(sample)
        XCTAssertEqual(clock.confirmed?["time"] as? Double, 60)
        sample["ended"] = false
        sample["timeAvailable"] = true
        clock.observe(sample)
        XCTAssertEqual(clock.confirmed?["time"] as? Double, 0)
        sample["trackRevision"] = NSNumber(value: 5)
        sample["buffering"] = true
        clock.observe(sample)
        XCTAssertNil(clock.confirmed)
        sample["time"] = 5.25
        sample["buffering"] = false
        clock.observe(sample)
        XCTAssertEqual(clock.confirmed?["time"] as? Double, 5.25)
        XCTAssertEqual(clock.confirmed?["duration"] as? Double, 0)
    }

    @MainActor
    func testNativeDeadlineReleasesPausedSamplesWithoutWebViewPolling() throws {
        continueAfterFailure = false
        let app = XCUIApplication()
        app.launchArguments = ["--sample-movie", "--lease-movie"]
        app.launch()
        defer { app.terminate() }
        XCUIDevice.shared.orientation = .portrait
        let open = app.buttons["Open lease"]
        waitForInitialControl(open, in: app)
        // A cold simulator may compile Core Image kernels for longer than
        // the grant lasts. Prepare the real screenshot path before opening it.
        let colors = CIContext()
        _ = try screenPixel(at: CGPoint(x: 0.5, y: 0.5), colors: colors)
        open.tap()
        XCTAssertTrue(app.staticTexts["Opened lease"].waitForExistence(timeout: 5), app.debugDescription)
        try waitForPixel("Network movie on Metal", timeout: 15, colors: colors) { $0[1] > 170 && max($0[0], $0[2]) < 65 }
        app.buttons["Movie samples"].tap()
        XCTAssertTrue(app.staticTexts["Using movie samples"].waitForExistence(timeout: 6), app.debugDescription)
        app.buttons["Seek blue"].tap()
        try waitForPixel("Network movie on the sample layer", colors: colors) { $0[2] > 170 && max($0[0], $0[1]) < 65 }
        // No playback command or status poll may be needed to remove the image.
        try waitForPixel("Native expiry cleared the picture", timeout: 25, colors: colors) { max($0[0], $0[1], $0[2]) < 16 }
        app.buttons["Inspect lease"].tap()
        XCTAssertTrue(app.staticTexts["Expired sample output released"].waitForExistence(timeout: 5), app.debugDescription)
        app.buttons["Replace lease"].tap()
        XCTAssertTrue(app.staticTexts["Replacement, paused true, width 128"].waitForExistence(timeout: 10), app.debugDescription)
        try waitForPixel("Replacement stayed visible past the original deadline") { $0[0] > 170 && max($0[1], $0[2]) < 65 }
        app.buttons["Close"].tap()
        XCTAssertTrue(app.staticTexts["Detached"].waitForExistence(timeout: 5))
    }

    @MainActor
    func testPortraitMasksOnlyTheCommentLayerOnMetal() throws {
        continueAfterFailure = false
        let app = XCUIApplication()
        app.launchArguments = ["--mask-movie"]
        app.launch()
        defer { app.terminate() }
        XCUIDevice.shared.orientation = .portrait
        waitForInitialControl(app.buttons["Open portrait"], in: app)
        app.buttons["Open portrait"].tap()
        XCTAssertTrue(app.staticTexts["Opened portrait"].waitForExistence(timeout: 8))
        func inspectUntil(_ expected: XCUIElement) {
            let deadline = Date().addingTimeInterval(20)
            repeat {
                app.buttons["Inspect mask"].tap()
                if expected.waitForExistence(timeout: 1) { return }
            } while Date() < deadline
            XCTFail("Unexpected foreground mask state. " + app.debugDescription)
        }
        let ready = app.staticTexts.matching(NSPredicate(format: "label MATCHES 'Mask providers [1-9][0-9]* decoder .*'")).firstMatch
        inspectUntil(ready)
        let original = ready.label
        let magenta: ([UInt8]) -> Bool = { $0[0] > 160 && $0[1] < 75 && $0[2] > 160 }
        let left = CGPoint(x: 0.30, y: 0.5), right = CGPoint(x: 0.70, y: 0.5)
        app.buttons["Mask on"].tap()
        try waitForPixel("Comment over background", timeout: 35, at: right, matching: magenta)
        try waitForPixel("Person clears comment", at: left) { !magenta($0) }
        if original.contains("videotoolbox") {
            inspectUntil(app.staticTexts[original.replacingOccurrences(of: "-copy", with: "")])
        }
        app.buttons["Seek blue"].tap()
        try waitForPixel("Mirrored background after seek", at: left, matching: magenta)
        try waitForPixel("Mirrored person after seek", at: right) { !magenta($0) }
        app.buttons["Mask off"].tap()
        try waitForPixel("Cleared comment layer", at: left) { !magenta($0) }
        inspectUntil(app.staticTexts[original])
        app.buttons["Mask on"].tap()
        try waitForPixel("Mask selected again", timeout: 35, at: left, matching: magenta)
        app.buttons["Movie samples"].tap()
        XCTAssertTrue(app.staticTexts["Using movie samples"].waitForExistence(timeout: 8))
        app.buttons["Inspect mask"].tap()
        XCTAssertTrue(app.staticTexts["Sample layer bypassed masking"].waitForExistence(timeout: 8))
        try waitForPixel("Detached GPU comment layer", at: left) { !magenta($0) }
    }

    @MainActor
    func testOneMovieSwitchesBetweenMetalAndLiveVideoToolboxSamples() throws {
        try exerciseSampleOutput(software: false)
    }

    @MainActor
    func testTenBitSoftwareMovieSwitchesBetweenMetalAndSamples() throws {
        try exerciseSampleOutput(software: true)
    }

    @MainActor
    func testSystemPictureCommandsBelongToTheCurrentMovie() throws {
        continueAfterFailure = false
        let app = XCUIApplication()
        app.launchArguments = ["--sample-movie", "--picture-movie"]
        app.launch()
        defer { app.terminate() }
        XCUIDevice.shared.orientation = .portrait
        let open = app.buttons["Open FFV1"]
        waitForInitialControl(open, in: app)
        open.tap()
        let green: ([UInt8]) -> Bool = { $0[1] > 170 && max($0[0], $0[2]) < 65 }
        try waitForPixel("Paused software movie", timeout: 30, matching: green)
        let rejected = app.staticTexts["The selected media has changed"]
        app.buttons["Stale picture"].tap()
        XCTAssertTrue(rejected.waitForExistence(timeout: 5), app.debugDescription)
        app.buttons["Picture"].tap()
        if AVPictureInPictureController.isPictureInPictureSupported() {
            XCTAssertTrue(app.staticTexts["Picture active"].waitForExistence(timeout: 12), app.debugDescription)
            app.buttons["Stale picture"].tap()
            XCTAssertTrue(rejected.waitForExistence(timeout: 5), app.debugDescription)
            app.buttons["Inspect output"].tap()
            XCTAssertTrue(app.staticTexts.matching(NSPredicate(format: "label BEGINSWITH 'avsamplebuffer '")).firstMatch
                .waitForExistence(timeout: 5), app.debugDescription)
            app.buttons["Picture"].tap()
            XCTAssertTrue(app.staticTexts["Picture restored"].waitForExistence(timeout: 12), app.debugDescription)
            try waitForPixel("Paused frame before system dismissal", matching: green)
            app.buttons["Picture"].tap()
            XCTAssertTrue(app.staticTexts["Picture active"].waitForExistence(timeout: 12), app.debugDescription)
            app.buttons["System exit"].tap()
            XCTAssertTrue(app.staticTexts["System picture restored"].waitForExistence(timeout: 10), app.debugDescription)
        } else {
            XCTAssertTrue(app.staticTexts["Picture unavailable"].waitForExistence(timeout: 5), app.debugDescription)
        }
        app.buttons["Inspect output"].tap()
        XCTAssertTrue(app.staticTexts.matching(NSPredicate(format: "label BEGINSWITH 'gpu-next ' AND label CONTAINS 'paused 1 ready 0'"))
            .firstMatch.waitForExistence(timeout: 8), app.debugDescription)
        try waitForPixel("Restored software movie", matching: green)
        if AVPictureInPictureController.isPictureInPictureSupported() {
            app.buttons["End picture"].tap()
            XCTAssertTrue(app.staticTexts["Awaiting native end"].waitForExistence(timeout: 12), app.debugDescription)
            XCTAssertTrue(app.staticTexts["Picture ended"].waitForExistence(timeout: 10), app.debugDescription)
        }
        app.buttons["Close"].tap()
        XCTAssertTrue(app.staticTexts["Detached"].waitForExistence(timeout: 5))
    }

    @MainActor
    private func exerciseSampleOutput(software: Bool) throws {
        continueAfterFailure = false
        let app = XCUIApplication()
        app.launchArguments = ["--sample-movie"]
        app.launch()
        defer { app.terminate() }
        XCUIDevice.shared.orientation = .portrait
        let name = software ? "software" : "timeline"
        let open = app.buttons[software ? "Open FFV1" : "Open AVC"]
        waitForInitialControl(open, in: app)
        open.tap()
        let green: ([UInt8]) -> Bool = { $0[1] > 170 && max($0[0], $0[2]) < 65 }
        let blue: ([UInt8]) -> Bool = { $0[2] > 170 && max($0[0], $0[1]) < 65 }
        let red: ([UInt8]) -> Bool = { $0[0] > 170 && max($0[1], $0[2]) < 65 }
        let white: ([UInt8]) -> Bool = { min($0[0], $0[1], $0[2]) > 200 }
        let caption = CGPoint(x: 0.25, y: 0.5)
        XCTAssertTrue(app.staticTexts["Opened " + name].waitForExistence(timeout: 8), app.debugDescription)
        try waitForPixel("Paused movie on Metal", timeout: 30, matching: green)
        app.buttons["Captions off"].tap()
        try waitForPixel("Unobstructed Metal frame", at: caption, matching: green)
        app.buttons["Movie samples"].tap()
        XCTAssertTrue(app.staticTexts["Using movie samples"].waitForExistence(timeout: 6), app.debugDescription)
        app.buttons["Seek blue"].tap()
        try waitForPixel("Same movie on the sample layer after seeking", matching: blue)
        app.buttons["Movie Metal"].tap()
        XCTAssertTrue(app.staticTexts["Using movie Metal"].waitForExistence(timeout: 6), app.debugDescription)
        try waitForPixel("Paused picture after detaching the first queue", matching: blue)
        app.buttons["Movie samples"].tap()
        XCTAssertTrue(app.staticTexts["Replaced sample layer"].waitForExistence(timeout: 6), app.debugDescription)
        try waitForPixel("Fresh sample layer retained the paused picture", matching: blue)
        app.buttons["Captions on"].tap()
        try waitForPixel("Paused sample layer composites ASS", at: caption, matching: white)
        try waitForPixel("Movie pixels outside the subtitle", matching: blue)
        app.buttons["Captions off"].tap()
        try waitForPixel("Paused sample layer removes ASS", at: caption, matching: blue)
        app.buttons["Inspect output"].tap()
        let sample = app.staticTexts.matching(NSPredicate(format: "label BEGINSWITH 'avsamplebuffer ' AND label CONTAINS 'paused 1 ready 1'")).firstMatch
        XCTAssertTrue(sample.waitForExistence(timeout: 6), app.debugDescription)
        let words = sample.label.split(separator: " ")
        XCTAssertEqual(words.count, 14)
        if software { XCTAssertTrue(["no", "none"].contains(String(words[1])), sample.label) }
        else { XCTAssertEqual(words[1], "videotoolbox") }
        let revision = try XCTUnwrap(UInt64(words[11]))
        XCTAssertGreaterThan(revision, 0)
        let position = try XCTUnwrap(Double(words[7])), clock = try XCTUnwrap(Double(words[9]))
        XCTAssertEqual(position, 3, accuracy: 0.13)
        XCTAssertEqual(clock, position, accuracy: 0.13)
        print(sample.label)
        app.buttons["Play video"].tap()
        try waitForPixel("Sample layer advances to the third segment", matching: red)
        app.buttons["Inspect output"].tap()
        XCTAssertTrue(app.staticTexts.matching(NSPredicate(format: "label ENDSWITH 'rate 1.500'")).firstMatch
            .waitForExistence(timeout: 5), app.debugDescription)
        app.buttons["Pause video"].tap()
        XCTAssertTrue(app.staticTexts[name + ".mkv, paused true, width 128"].waitForExistence(timeout: 6), app.debugDescription)
        app.buttons["Captions on"].tap()
        try waitForPixel("ASS on the last sample segment", at: caption, matching: white)
        app.buttons["Movie Metal"].tap()
        XCTAssertTrue(app.staticTexts["Using movie Metal"].waitForExistence(timeout: 6), app.debugDescription)
        try waitForPixel("Paused movie returns from sample output to Metal", matching: red)
        try waitForPixel("Metal retained the sample layer's selected subtitle", at: caption, matching: white)
        app.buttons["Captions off"].tap()
        try waitForPixel("Restored Metal hides the subtitle", at: caption, matching: red)
        app.buttons["Seek blue"].tap()
        try waitForPixel("Restored Metal decoder seeks back to blue", matching: blue)
        app.buttons["Inspect output"].tap()
        let metal = app.staticTexts.matching(NSPredicate(format: "label BEGINSWITH 'gpu-next ' AND label CONTAINS 'paused 1 ready 0 position 3.'")).firstMatch
        XCTAssertTrue(metal.waitForExistence(timeout: 6), app.debugDescription)
        XCTAssertTrue(metal.label.contains("revision \(revision) "), metal.label)
        print(metal.label)
        app.buttons["Close"].tap()
        XCTAssertTrue(app.staticTexts["Detached"].waitForExistence(timeout: 5))
    }
#endif

    @MainActor
    func testSwitchSurfacesUnderTheWebView() throws {
        continueAfterFailure = false
        let app = XCUIApplication()
        XCUIDevice.shared.orientation = .portrait
        app.launchArguments = []
        app.launch()
        let metal = app.buttons["Metal"], sample = app.buttons["Sample"]
        waitForInitialControl(metal, in: app)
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
        _ = movieCell(in: app, folderName: "SurfaceHost")
        let cancel = app.navigationBars.buttons["Cancel"]
        cancel.tap()
        XCTAssertTrue(cancel.waitForNonExistence(timeout: 8), app.debugDescription)
        XCTAssertTrue(app.staticTexts["movie.mkv, paused true, width 128"].waitForExistence(timeout: 6), app.debugDescription)
        try waitForPixel("Cancelled picker retained the paused position", matching: blue)
        open.tap()
        selectMovie(in: app, folderName: "SurfaceHost")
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
