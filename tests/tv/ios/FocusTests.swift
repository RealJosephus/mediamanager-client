import AVKit
import CoreImage
import XCTest

final class FocusTests: XCTestCase {
    @MainActor
    func focused(_ label: String) -> XCUIElement {
        app.descendants(matching: .any).matching(NSPredicate(format: "label == %@ AND hasFocus == YES", label)).firstMatch
    }

    @MainActor lazy var app = XCUIApplication(bundleIdentifier: "dev.mediamanager.tv")

    @MainActor
    func pixel(_ expected: [Int], name: String, x: CGFloat = 0.5, y: CGFloat = 0.5) throws -> [UInt8] {
        let deadline = Date().addingTimeInterval(12)
        let context = CIContext()
        var pixel = [UInt8](repeating: 0, count: 4)
        repeat {
            let image = try XCTUnwrap(XCUIScreen.main.screenshot().image.cgImage)
            let sample = CGRect(x: floor(CGFloat(image.width) * x), y: CGFloat(image.height - 1) - floor(CGFloat(image.height) * y),
                                width: 1, height: 1)
            pixel.withUnsafeMutableBytes {
                context.render(CIImage(cgImage: image), toBitmap: $0.baseAddress!, rowBytes: 4,
                               bounds: sample, format: .RGBA8, colorSpace: CGColorSpace(name: CGColorSpace.sRGB))
            }
            if zip(pixel, expected).allSatisfy({ abs(Int($0.0) - $0.1) <= 8 }) { break }
            RunLoop.current.run(until: Date().addingTimeInterval(0.1))
        } while Date() < deadline
        XCTAssertTrue(zip(pixel, expected).allSatisfy { abs(Int($0.0) - $0.1) <= 8 }, "\(name) \(pixel)")
        return pixel
    }

    @MainActor
    func checkSeekThumbnail() throws {
        let context = CIContext()
        let deadline = Date().addingTimeInterval(12)
        var buffer = [UInt8](repeating: 0, count: 320 * 180 * 4)
        var count = 0
        repeat {
            let screenshot = XCUIScreen.main.screenshot()
            let image = try XCTUnwrap(screenshot.image.cgImage)
            let sample = CIImage(cgImage: image).transformed(by: CGAffineTransform(
                scaleX: 320 / CGFloat(image.width), y: 180 / CGFloat(image.height)))
            buffer.withUnsafeMutableBytes {
                context.render(sample, toBitmap: $0.baseAddress!, rowBytes: 320 * 4,
                               bounds: CGRect(x: 0, y: 0, width: 320, height: 180),
                               format: .RGBA8, colorSpace: CGColorSpace(name: CGColorSpace.sRGB))
            }
            // Both the lime main movie and the magenta preview must be
            // visible in this same frame before pressing Select or Menu.
            count = 0
            for y in 22..<158 {
                for x in 110...210 {
                    let i = (320 * y + x) * 4
                    if buffer[i] > 200 && buffer[i + 1] < 45 && buffer[i + 2] > 200 { count += 1 }
                }
            }
            let main = (320 * 90 + 80) * 4
            if buffer[main] < 30 && buffer[main + 1] > 220 && buffer[main + 2] < 30 && (48..<4000).contains(count) {
                let evidence = XCTAttachment(screenshot: screenshot)
                evidence.name = "Paused movie and seek thumbnail"
                evidence.lifetime = .keepAlways
                add(evidence)
                return
            }
            RunLoop.current.run(until: Date().addingTimeInterval(0.15))
        } while Date() < deadline
        XCTFail("Missing magenta thumbnail on lime frame, area=\(count)")
    }

    @MainActor
    func openLibrary() {
        app.launch()
        XCTAssertTrue(focused("Network television").waitForExistence(timeout: 45), app.debugDescription)
    }

    @MainActor
    func cycleForeground() {
        XCUIRemote.shared.press(.home)
        XCTAssertTrue(app.wait(for: .runningBackground, timeout: 5) || app.wait(for: .runningBackgroundSuspended, timeout: 5))
        app.activate()
        XCTAssertTrue(app.wait(for: .runningForeground, timeout: 10), app.debugDescription)
    }

    @MainActor
    func waitForPicture(_ button: XCUIElement, active expected: Bool) {
        let ready = XCTNSPredicateExpectation(predicate: NSPredicate { _, _ in
            guard button.exists, button.isEnabled else { return false }
            let value = button.value as? String
            let active = value == "1" || value?.components(separatedBy: ", ").contains("checked") == true
            return active == expected
        }, object: button)
        XCTAssertEqual(XCTWaiter.wait(for: [ready], timeout: 12), .completed, app.debugDescription)
    }

    @MainActor
    func exercisePictureInPicture(background: Bool, codec: String = "h264", live: Bool = false) {
        let remote = XCUIRemote.shared
        let label = "Picture in picture"
        let button = app.descendants(matching: .any).matching(NSPredicate(format: "label == %@", label)).firstMatch
        let metal = app.staticTexts.matching(NSPredicate(format: "label CONTAINS 'gpu-next' AND label CONTAINS %@", codec)).firstMatch
        let samples = app.staticTexts.matching(NSPredicate(format: "label CONTAINS 'avsamplebuffer' AND label CONTAINS %@", codec)).firstMatch
        selectButton("Statistics")
        XCTAssertTrue(metal.waitForExistence(timeout: 10), app.debugDescription)
        let input = app.staticTexts.matching(NSPredicate(format: "label CONTAINS %@ AND label CONTAINS %@",
            "Channel input H264 · 256 × 144", "Channel input · Audio track 1 AAC")).firstMatch
        if live { XCTAssertTrue(input.waitForExistence(timeout: 10), app.debugDescription) }
        if codec == "ffv1" { XCTAssertFalse(metal.label.contains("videotoolbox"), metal.label) }
        if AVPictureInPictureController.isPictureInPictureSupported() {
            selectButton(label, type: .any)
            XCTAssertTrue(samples.waitForExistence(timeout: 12), app.debugDescription)
            waitForPicture(button, active: true)
            let evidence = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
            evidence.name = codec + " movie in system Picture in Picture"
            evidence.lifetime = .keepAlways
            add(evidence)
            if background {
                remote.press(.playPause)
                XCTAssertTrue(app.buttons["Pause"].waitForExistence(timeout: 5), app.debugDescription)
                remote.press(.home)
                XCTAssertTrue(app.wait(for: .runningBackground, timeout: 5), app.debugDescription)
                RunLoop.current.run(until: Date().addingTimeInterval(2))
                XCTAssertEqual(app.state, .runningBackground)
                app.activate()
                XCTAssertTrue(app.wait(for: .runningForeground, timeout: 10), app.debugDescription)
                XCTAssertTrue(app.buttons["Pause"].waitForExistence(timeout: 5), app.debugDescription)
                remote.press(.playPause)
            }
            XCTAssertTrue(app.buttons["Play"].waitForExistence(timeout: 5), app.debugDescription)
            // tvOS can restore the inline renderer when the app is activated.
            if samples.exists { selectButton(label, type: .any) }
            XCTAssertTrue(metal.waitForExistence(timeout: 10), app.debugDescription)
            waitForPicture(button, active: false)
            XCTAssertFalse(samples.exists, app.debugDescription)
            if codec == "ffv1" {
                // A late dismissal from the first controller must not
                // dismiss the second one or start the paused software movie.
                selectButton(label, type: .any)
                waitForPicture(button, active: true)
                XCTAssertTrue(samples.waitForExistence(timeout: 10), app.debugDescription)
                XCTAssertTrue(app.buttons["Play"].exists, app.debugDescription)
                selectButton(label, type: .any)
                waitForPicture(button, active: false)
                XCTAssertTrue(metal.waitForExistence(timeout: 10), app.debugDescription)
            }
        } else {
            XCTAssertFalse(button.exists, app.debugDescription)
            print("Picture in Picture is unavailable on this device or decoder: \(metal.label)")
        }
        selectButton("Statistics")
        if live {
            XCTAssertTrue(input.waitForNonExistence(timeout: 5), app.debugDescription)
            selectButton("Statistics")
            XCTAssertTrue(input.waitForExistence(timeout: 5), app.debugDescription)
            selectButton("Statistics")
        }
    }

    @MainActor
    func selectButton(_ pattern: String, type: XCUIElement.ElementType = .button, activate: Bool = true,
                      file: StaticString = #filePath, line: UInt = #line) {
        let target = app.descendants(matching: type).matching(NSPredicate(format: "label MATCHES %@", pattern)).firstMatch
        let current = app.descendants(matching: .any).matching(NSPredicate(format: "hasFocus == YES")).firstMatch
        let remote = XCUIRemote.shared
        XCTAssertTrue(target.waitForExistence(timeout: 15), app.debugDescription, file: file, line: line)
        if !target.isEnabled {
            let enabled = XCTNSPredicateExpectation(predicate: NSPredicate(format: "enabled == YES"), object: target)
            XCTAssertEqual(XCTWaiter.wait(for: [enabled], timeout: 10), .completed, app.debugDescription, file: file, line: line)
        }
        var attempted = Set<String>()
        // The shelf can wrap on narrower TVs. Use the actual rows and let the remote move focus.
        for _ in 0..<20 {
            if target.hasFocus {
                if activate { remote.press(.select) }
                return
            }
            guard current.exists else {
                if attempted.insert("entry").inserted { remote.press(.down); continue }
                break
            }
            let origin = current.frame, end = target.frame
            var directions: [XCUIRemote.Button] = []
            if end.midY > origin.maxY { directions.append(.down) }
            if end.midY < origin.minY { directions.append(.up) }
            if abs(end.midX - origin.midX) > 1 { directions.append(end.midX > origin.midX ? .right : .left) }
            let key = "\(current.label) \(Int(origin.midX)),\(Int(origin.midY))"
            guard let next = directions.first(where: { attempted.insert("\(key) \($0.rawValue)").inserted }) else { break }
            remote.press(next)
        }
        XCTFail("Could not reach \(pattern) with the remote. \(attempted)\n\(app.debugDescription)", file: file, line: line)
    }

    @MainActor
    func checkNavigationIcon(_ label: String, file: StaticString = #filePath, line: UInt = #line) {
        let button = app.buttons[label].firstMatch
        XCTAssertTrue(button.waitForExistence(timeout: 10), app.debugDescription, file: file, line: line)
        let bounds = button.frame
        XCTAssertGreaterThan(bounds.width, 0, file: file, line: line)
        XCTAssertEqual(bounds.width, bounds.height, accuracy: 2, file: file, line: line)
        if label == "Back" {
            XCTAssertLessThan(bounds.maxX, app.frame.midX, file: file, line: line)
            XCTAssertLessThan(bounds.maxY, app.frame.height / 3, file: file, line: line)
        }
    }

    @MainActor
    func testOutboundProxySurvivesProcessRestart() {
        func checkMode(_ label: String) {
            let choice = app.descendants(matching: .any).matching(NSPredicate(format: "label == %@", label)).firstMatch
            XCTAssertTrue(choice.waitForExistence(timeout: 10), app.debugDescription)
            XCTAssertTrue((choice.value as? String)?.components(separatedBy: ", ").contains("checked") == true, app.debugDescription)
        }
        for (current, next) in [("Use system proxy", "Direct connection"), ("Direct connection", "Use system proxy")] {
            openLibrary()
            selectButton("Customize home")
            selectButton("Outbound proxy", type: .any)
            checkMode(current)
            selectButton(next, type: .any)
            selectButton("Save")
            XCTAssertTrue(app.staticTexts["Proxy settings saved."].waitForExistence(timeout: 10), app.debugDescription)
            app.terminate()
        }
        openLibrary()
        selectButton("Customize home")
        selectButton("Outbound proxy", type: .any)
        checkMode("Use system proxy")
        app.terminate()
    }

    @MainActor
    func testBooksRenderTurnAndResumeOnAppleTV() throws {
        try exerciseBooks()
    }

    @MainActor
    func testPlaybackPluginResetPersistsAcrossLaunch() {
        continueAfterFailure = false
        let label = "Standard video shaders · "
        openLibrary()
        selectButton("Sources")
        for (previous, next) in [("On demand", "On"), ("On", "Off"), ("Off", "On demand")] {
            selectButton(label + previous)
            XCTAssertTrue(focused(previous).waitForExistence(timeout: 5), app.debugDescription)
            selectButton(next, type: .any)
            XCTAssertTrue(focused(label + next).waitForExistence(timeout: 10), app.debugDescription)
        }
        app.terminate()
        openLibrary()
        selectButton("Sources")
        selectButton(label + "On demand")
        XCTAssertTrue(focused("On demand").waitForExistence(timeout: 5), app.debugDescription)
        XCUIRemote.shared.press(.menu)
        XCTAssertTrue(focused(label + "On demand").waitForExistence(timeout: 5), app.debugDescription)
        app.terminate()
    }

    @MainActor
    func testReceiverVideoControlsRespectThePausedPictureAndTrackDialog() async throws {
        continueAfterFailure = false
        let resource = try XCTUnwrap(Bundle(for: FocusTests.self).url(forResource: "tv-cache-port", withExtension: "txt"))
        let port = try String(contentsOf: resource, encoding: .utf8).trimmingCharacters(in: .whitespacesAndNewlines)
        let endpoint = try XCTUnwrap(URL(string: "https://127.0.0.1:\(port)/test-receiver"))
        func send(_ action: String) async throws {
            var request = URLRequest(url: endpoint.appending(queryItems: [URLQueryItem(name: "action", value: action)]))
            request.httpMethod = "POST"
            let (_, response) = try await URLSession.shared.data(for: request)
            XCTAssertEqual((response as? HTTPURLResponse)?.statusCode, 204, action)
        }
        func waitForCommands(_ required: Set<String>, excluding absent: Set<String> = []) async throws {
            let deadline = Date().addingTimeInterval(30)
            var commands = Set<String>()
            repeat {
                let (data, _) = try await URLSession.shared.data(from: endpoint)
                commands = try JSONDecoder().decode(Set<String>.self, from: data)
                if required.isSubset(of: commands) && absent.isDisjoint(with: commands) { return }
                try await Task.sleep(nanoseconds: 200_000_000)
            } while Date() < deadline
            XCTFail("Expected \(required), excluding \(absent), received \(commands)")
        }

        openLibrary()
        selectButton("Sources")
        selectButton("Receive on this TV")
        let instructions = app.staticTexts["On the same account, choose Play on another device."]
        XCTAssertTrue(instructions.waitForExistence(timeout: 20), app.debugDescription)
        let display: Set<String> = ["ToggleStats", "ToggleOsd"]
        let video = display.union(["SetAudioStreamIndex", "SetSubtitleStreamIndex"])
        try await send("play")
        try await waitForCommands(video)
        _ = try pixel([255, 0, 254], name: "Receiver movie")
        try await send("pause")
        let play = app.buttons["Play"]
        XCTAssertTrue(play.waitForExistence(timeout: 10), app.debugDescription)
        let stats = app.staticTexts.matching(NSPredicate(format: "label CONTAINS 'gpu-next' AND label CONTAINS 'h264'")).firstMatch
        try await send("stats")
        XCTAssertTrue(stats.waitForExistence(timeout: 10), app.debugDescription)
        try await send("osd")
        XCTAssertTrue(play.waitForNonExistence(timeout: 10), app.debugDescription)
        XCTAssertTrue(stats.waitForNonExistence(timeout: 5), app.debugDescription)
        _ = try pixel([255, 0, 254], name: "Hidden receiver controls")
        try await send("osd")
        XCTAssertTrue(focused("Play").waitForExistence(timeout: 10), app.debugDescription)
        XCTAssertFalse(stats.exists, app.debugDescription)

        selectButton("Audio and subtitles")
        checkNavigationIcon("Close")
        try await waitForCommands(["SetAudioStreamIndex"], excluding: display)
        try await send("stats")
        try await send("osd")
        try await send("audio")
        let selected = app.descendants(matching: .any).matching(NSPredicate(
            format: "label == %@ AND (value == '1' OR value MATCHES '(?:.*, )?checked')", "Commentary · French")).firstMatch
        XCTAssertTrue(selected.waitForExistence(timeout: 15), app.debugDescription)
        XCUIRemote.shared.press(.menu)
        XCTAssertTrue(focused("Audio and subtitles").waitForExistence(timeout: 5), app.debugDescription)
        try await waitForCommands(video)
        XCTAssertFalse(stats.exists, app.debugDescription)
        try await send("stats")
        XCTAssertTrue(stats.waitForExistence(timeout: 10), app.debugDescription)
        try await send("stop")
        XCTAssertTrue(instructions.waitForExistence(timeout: 15), app.debugDescription)
        try await waitForCommands(["DisplayMessage"], excluding: video)
        selectButton("Stop receiving")
        try await waitForCommands([], excluding: ["DisplayMessage"])
        app.terminate()
    }

    @MainActor
    func testMigrationNavigation() {
        continueAfterFailure = false
        let remote = XCUIRemote.shared
        openLibrary()
        selectButton("Sources")
        selectButton("Manage server")
        selectButton("Create or migrate a server")
        selectButton("Import from Jellyfin")
        selectButton("Review on this server")
        let source = "Source · Jellyfin · "
        selectButton(source + "Native installation")
        selectButton("Docker container", type: .any)
        let docker = app.buttons[source + "Docker container"]
        XCTAssertTrue(docker.waitForExistence(timeout: 10), app.debugDescription)
        for useHeader in [false, true] {
            selectButton("Continue")
            XCTAssertTrue(app.staticTexts["Folders"].waitForExistence(timeout: 10), app.debugDescription)
            let path = app.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS '/mnt/television/migration'"))
            XCTAssertTrue(path.firstMatch.waitForExistence(timeout: 5), app.debugDescription)
            checkNavigationIcon("Back to deployment")
            if useHeader { selectButton("Back to deployment") }
            else { remote.press(.menu) }
            XCTAssertTrue(app.staticTexts["Deployment"].waitForExistence(timeout: 10), app.debugDescription)
            XCTAssertTrue(docker.waitForExistence(timeout: 10), app.debugDescription)
        }
        remote.press(.menu)
        XCTAssertTrue(app.buttons["Review on this server"].waitForExistence(timeout: 10), app.debugDescription)
        remote.press(.menu)
        XCTAssertTrue(focused("Import from Jellyfin").waitForExistence(timeout: 10), app.debugDescription)
        selectButton("Import from Emby")
        XCTAssertTrue(app.buttons["Review on this server"].waitForExistence(timeout: 10), app.debugDescription)
        remote.press(.menu)
        XCTAssertTrue(focused("Import from Emby").waitForExistence(timeout: 10), app.debugDescription)
        remote.press(.menu)
        XCTAssertTrue(focused("Create or migrate a server").waitForExistence(timeout: 10), app.debugDescription)
        app.terminate()
    }

    @MainActor
    func testServerBackupReviewAndCancel() {
        continueAfterFailure = false
        openLibrary()
        selectButton("Sources")
        selectButton("Manage server")
        selectButton("Copy a backup", type: .any)
        selectButton("Copy and verify")
        XCTAssertTrue(focused("Cancel").waitForExistence(timeout: 10), app.debugDescription)
        let review = app.descendants(matching: .any)
        let prompt = "Copy this ZIP to the displayed folder and verify it? Existing files will be kept."
        XCTAssertTrue(review.matching(NSPredicate(format: "label == %@", prompt)).firstMatch.exists, app.debugDescription)
        XCUIRemote.shared.press(.up)
        let content = review.matching(NSPredicate(format: "hasFocus == YES AND label != 'Cancel' AND label != 'Copy and verify'"))
        XCTAssertTrue(content.firstMatch.waitForExistence(timeout: 5), app.debugDescription)
        for pair in [("/mnt/archive", "A drive failure can destroy both copies."), ("evening.zip", "Timeline previews")] {
            let detail = review.matching(NSPredicate(format: "label CONTAINS %@ AND label CONTAINS %@", pair.0, pair.1))
            XCTAssertTrue(detail.firstMatch.exists, app.debugDescription)
        }
        XCUIRemote.shared.press(.menu)
        XCTAssertTrue(focused("Copy and verify").waitForExistence(timeout: 5), app.debugDescription)
        XCUIRemote.shared.press(.select)
        XCTAssertTrue(focused("Cancel").waitForExistence(timeout: 10), app.debugDescription)
        XCUIRemote.shared.press(.select)
        XCTAssertTrue(focused("Copy and verify").waitForExistence(timeout: 5), app.debugDescription)
        XCTAssertFalse(review.matching(NSPredicate(format: "label == %@", prompt)).firstMatch.exists, app.debugDescription)
        app.terminate()
    }

    @MainActor
    func testScheduledTaskConfirmationAndReadback() {
        continueAfterFailure = false
        let remote = XCUIRemote.shared
        openLibrary()
        selectButton("Sources")
        selectButton("Manage server")
        selectButton("Scheduled tasks")
        selectButton("Verify artwork")
        for (action, prompt, result) in [
            ("Run task now", "Run Verify artwork?", "Task start requested."),
            ("Stop task", "Stop Verify artwork?", "Task cancellation requested.")
        ] {
            selectButton(action)
            XCTAssertTrue(focused("Cancel").waitForExistence(timeout: 10), app.debugDescription)
            let question = app.descendants(matching: .any).matching(NSPredicate(format: "label == %@", prompt))
            XCTAssertTrue(question.firstMatch.waitForExistence(timeout: 5), app.debugDescription)
            remote.press(.select)
            XCTAssertTrue(focused(action).waitForExistence(timeout: 5), app.debugDescription)
            remote.press(.select)
            XCTAssertTrue(focused("Cancel").waitForExistence(timeout: 10), app.debugDescription)
            remote.press(.down)
            XCTAssertTrue(focused(action).waitForExistence(timeout: 5), app.debugDescription)
            remote.press(.select)
            XCTAssertTrue(app.staticTexts[result].waitForExistence(timeout: 10), app.debugDescription)
            if action == "Run task now" {
                let progress = app.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS %@", "37%"))
                XCTAssertTrue(progress.firstMatch.waitForExistence(timeout: 10), app.debugDescription)
            }
        }
        selectButton("Run task now", activate: false)
        XCTAssertFalse(app.buttons["Stop task"].exists, app.debugDescription)
        app.terminate()
    }

    @MainActor
    func testServerFilesCancelAndReapplyAfterNetworkConflict() {
        continueAfterFailure = false
        let remote = XCUIRemote.shared
        func selectFocused(_ label: String, file: StaticString = #filePath, line: UInt = #line) {
            XCTAssertTrue(focused(label).waitForExistence(timeout: 10), app.debugDescription, file: file, line: line)
            remote.press(.select)
        }
        func browse() {
            selectFocused("Open directory · Choose")
            selectFocused("Key store")
            selectButton("Choose file · Choose")
            XCTAssertTrue(focused("Television certificate").waitForExistence(timeout: 10), app.debugDescription)
            XCTAssertFalse(app.descendants(matching: .any).matching(NSPredicate(format: "label == 'Archives'")).firstMatch.exists)
        }
        openLibrary()
        selectButton("Sources")
        selectButton("Manage server")
        selectButton("Network", type: .any)
        selectButton("Browse files")
        XCTAssertTrue(focused("Open directory · Choose").waitForExistence(timeout: 10), app.debugDescription)
        remote.press(.down)
        XCTAssertTrue(focused("Cancel browsing").waitForExistence(timeout: 5), app.debugDescription)
        remote.press(.up)
        browse()
        remote.press(.menu)
        XCTAssertTrue(focused("Choose file · Choose").waitForExistence(timeout: 5), app.debugDescription)
        remote.press(.menu)
        XCTAssertTrue(focused("Browse files").waitForExistence(timeout: 5), app.debugDescription)
        XCTAssertTrue(app.staticTexts["No file selected."].exists, app.debugDescription)
        XCTAssertFalse(app.buttons["Apply changes"].exists)
        remote.press(.select)
        browse()
        remote.press(.select)
        XCTAssertTrue(focused("Browse files").waitForExistence(timeout: 5), app.debugDescription)
        XCTAssertTrue(app.staticTexts["Review changes"].waitForExistence(timeout: 5), app.debugDescription)
        selectButton("Apply changes")
        selectFocused("Keep my edits")
        XCTAssertTrue(focused("Apply changes").waitForExistence(timeout: 10), app.debugDescription)
        let file = app.staticTexts["/keys/TV & cinema.pfx"].firstMatch
        XCTAssertTrue(file.waitForExistence(timeout: 5), app.debugDescription)
        remote.press(.select)
        XCTAssertTrue(app.staticTexts["Changes saved."].waitForExistence(timeout: 10), app.debugDescription)
        selectButton("Browse files", activate: false)
        XCTAssertTrue(file.exists, app.debugDescription)
        XCTAssertTrue(app.buttons["Clear file selection"].exists)
        XCTAssertFalse(app.debugDescription.contains("server-private"))
        app.terminate()
    }

    @MainActor
    func testFreshServerAccess() throws {
        continueAfterFailure = false
        let resource = try XCTUnwrap(Bundle(for: FocusTests.self).url(forResource: "tv-access-port", withExtension: "txt"))
        let port = try String(contentsOf: resource, encoding: .utf8).trimmingCharacters(in: .whitespacesAndNewlines)
        let remote = XCUIRemote.shared
        func enter(_ label: String, _ text: String, secure: Bool = false) {
            selectButton(label, type: secure ? .secureTextField : .textField)
            XCTAssertTrue(app.keyboards.firstMatch.waitForExistence(timeout: 15), app.debugDescription)
            app.typeText(text)
            remote.press(.menu)
            let closed = XCTNSPredicateExpectation(predicate: NSPredicate(format: "exists == false"), object: app.keyboards.firstMatch)
            XCTAssertEqual(XCTWaiter.wait(for: [closed], timeout: 8), .completed, app.debugDescription)
        }
        app.launch()
        XCTAssertTrue(focused("Media library").waitForExistence(timeout: 45), app.debugDescription)
        remote.press(.select)
        selectButton("Sign in to MediaManager Server")
        XCTAssertTrue(focused("Back").waitForExistence(timeout: 10), app.debugDescription)
        enter("Server URL", "http://127.0.0.1:\(port)/library")
        selectButton("Set up or recover access")
        XCTAssertTrue(app.staticTexts["Account recovery"].waitForExistence(timeout: 15), app.debugDescription)
        let target = app.staticTexts["Television · http://127.0.0.1:\(port)/library"]
        XCTAssertTrue(target.waitForExistence(timeout: 5), app.debugDescription)
        enter("Username", "viewer")
        selectButton("Continue")
        XCTAssertTrue(app.secureTextFields["Recovery code"].waitForExistence(timeout: 15), app.debugDescription)
        selectButton("Cancel")
        XCTAssertTrue(app.textFields["Server URL"].waitForExistence(timeout: 10), app.debugDescription)
        XCTAssertFalse(app.secureTextFields["Recovery code"].exists)
        // The original address must survive both cancellation and a completed reset.
        selectButton("Set up or recover access")
        XCTAssertTrue(app.staticTexts["Account recovery"].waitForExistence(timeout: 15), app.debugDescription)
        enter("Username", "viewer")
        selectButton("Continue")
        enter("Recovery code", "98765432", secure: true)
        selectButton("Reset password")
        let rejected = app.staticTexts.matching(NSPredicate(format: "label CONTAINS 'rejected or expired'")).firstMatch
        XCTAssertTrue(rejected.waitForExistence(timeout: 15), app.debugDescription)
        XCTAssertTrue(target.exists, app.debugDescription)
        let password = "69380527"
        enter("Recovery code", password, secure: true)
        selectButton("Reset password")
        XCTAssertTrue(app.staticTexts["Password reset"].waitForExistence(timeout: 15), app.debugDescription)
        let reset = app.staticTexts.matching(NSPredicate(format: "label BEGINSWITH 'viewer' AND label CONTAINS 'Sign in with the code'")).firstMatch
        XCTAssertTrue(reset.waitForExistence(timeout: 5), app.debugDescription)
        XCTAssertFalse(app.debugDescription.contains(password))
        selectButton("Done")
        XCTAssertTrue(app.textFields["Server URL"].waitForExistence(timeout: 10), app.debugDescription)
        XCTAssertFalse(app.secureTextFields["Recovery code"].exists)
        enter("Username", "viewer")
        enter("Password", password, secure: true)
        selectButton("Sign in")
        XCTAssertTrue(focused("Network television").waitForExistence(timeout: 45), app.debugDescription)
        app.terminate()
        openLibrary()
        app.terminate()
    }

    @MainActor
    func testSignedDirectoryPlaybackAcrossHome() async throws {
        continueAfterFailure = false
        let resource = try XCTUnwrap(Bundle(for: FocusTests.self).url(forResource: "tv-cache-port", withExtension: "txt"))
        let port = try String(contentsOf: resource, encoding: .utf8).trimmingCharacters(in: .whitespacesAndNewlines)
        let endpoint = try XCTUnwrap(URL(string: "https://127.0.0.1:\(port)/signed-movie-clock"))
        struct Clock: Decodable { let phase: Int; let remaining: Int }
        func waitForInput(_ phase: Int) async throws -> Date {
            let deadline = Date().addingTimeInterval(45)
            repeat {
                let (data, _) = try await URLSession.shared.data(from: endpoint)
                let state = try JSONDecoder().decode(Clock.self, from: data)
                XCTAssertGreaterThanOrEqual(state.phase, 0, "A signed media request was rejected")
                if state.phase == phase { return Date().addingTimeInterval(Double(state.remaining) / 1000) }
                try await Task.sleep(nanoseconds: 200_000_000)
            } while Date() < deadline
            throw NSError(domain: "Signed movie \(phase) was never read", code: 1)
        }

        let remote = XCUIRemote.shared
        app.launch()
        XCTAssertTrue(app.buttons["Server files"].waitForExistence(timeout: 45), app.debugDescription)
        selectButton("Server files")
        selectButton("Café", type: .any)
        selectButton("Timed[.]mkv", type: .any)
        selectButton("Play")
        XCTAssertTrue(app.buttons["Pause"].waitForExistence(timeout: 15), app.debugDescription)
        _ = try pixel([0, 255, 0], name: "Signed directory movie")
        remote.press(.playPause)
        XCTAssertTrue(app.buttons["Play"].waitForExistence(timeout: 5), app.debugDescription)
        selectButton("Forward 5 s", activate: false)
        for _ in 0..<6 { remote.press(.select) }
        _ = try pixel([255, 0, 254], name: "Paused signed movie before renewal")
        let cutoff = try await waitForInput(2)
        XCTAssertTrue(app.buttons["Play"].waitForExistence(timeout: 10), app.debugDescription)
        _ = try pixel([255, 0, 254], name: "Paused signed movie after renewal")
        remote.press(.home)
        XCTAssertTrue(app.wait(for: .runningBackground, timeout: 5) || app.wait(for: .runningBackgroundSuspended, timeout: 5))
        let remaining = cutoff.timeIntervalSinceNow
        XCTAssertGreaterThan(remaining, 0)
        try await Task.sleep(nanoseconds: UInt64((max(0, remaining) + 1) * 1_000_000_000))
        app.activate()
        XCTAssertTrue(app.wait(for: .runningForeground, timeout: 10), app.debugDescription)
        _ = try await waitForInput(3)
        XCTAssertTrue(app.buttons["Play"].waitForExistence(timeout: 10), app.debugDescription)
        _ = try pixel([255, 0, 254], name: "Fresh signed playback after the background cutoff")
        remote.press(.menu)
        let resume = app.buttons.matching(NSPredicate(format: "label MATCHES 'Resume playback · 0:[23][0-9]'")).firstMatch
        XCTAssertTrue(resume.waitForExistence(timeout: 10), app.debugDescription)
        app.terminate()
    }

    @MainActor
    func testNativeServerLibraryRestoresAndResumes() throws {
        continueAfterFailure = false
        let remote = XCUIRemote.shared
        openLibrary()
        remote.press(.select)
        XCTAssertTrue(focused("Resume playback · 0:32").waitForExistence(timeout: 15), app.debugDescription)
        checkNavigationIcon("Back")
        checkNavigationIcon("Start over")
        selectButton("Ocean stories")
        selectButton("Distant coast", type: .any, activate: false)
        remote.press(.menu)
        selectButton("Harbor Films")
        selectButton("Harbor lights", type: .any, activate: false)
        remote.press(.menu)
        selectButton("Festival preview", activate: false)
        selectButton("Resume playback · 0:32")
        XCTAssertTrue(app.staticTexts["The media request failed (HTTP 403)."].waitForExistence(timeout: 15), app.debugDescription)
        XCTAssertFalse(app.buttons["Try server transcode"].exists)
        selectButton("Retry")
        XCTAssertTrue(focused("Pause").waitForExistence(timeout: 15), app.debugDescription)
        _ = try pixel([255, 0, 254], name: "Network resume")
        remote.press(.playPause)
        XCTAssertTrue(focused("Play").waitForExistence(timeout: 5), app.debugDescription)
        let play = app.buttons["Play"].firstMatch.frame
        let tracks = app.buttons["Audio and subtitles"].firstMatch.frame
        let seek = app.descendants(matching: .any)["Seek"].firstMatch.frame
        XCTAssertEqual(app.buttons.matching(identifier: "Play").count, 1)
        XCTAssertLessThan(seek.maxY, play.minY)
        XCTAssertEqual(play.midY, tracks.midY, accuracy: 2)
        XCTAssertLessThan(play.maxX, app.frame.midX)
        XCTAssertGreaterThan(tracks.minX, app.frame.midX)
        selectButton("Audio and subtitles")
        checkNavigationIcon("Close")
        selectButton("Commentary · French", type: .any)
        selectButton("Off", type: .any)
        selectButton("Audio delay [(]ms[)] · [+]10 ms")
        selectButton("Subtitle delay [(]ms[)] · -10 ms")
        remote.press(.menu)
        XCTAssertTrue(focused("Audio and subtitles").waitForExistence(timeout: 5), app.debugDescription)
        // The server log must still show one direct session, the same source
        // tracks and an unchanged paused position at the quality handover.
        exercisePictureInPicture(background: false)
        _ = try pixel([255, 0, 254], name: "Original movie after picture restoration")
        selectButton("Playback settings")
        selectButton("Player volume −5%")
        XCTAssertTrue(app.staticTexts["95%"].waitForExistence(timeout: 5), app.debugDescription)
        selectButton("Mute")
        selectButton("1[.]5×", type: .any)
        remote.press(.menu)
        XCTAssertTrue(focused("Playback settings").waitForExistence(timeout: 5), app.debugDescription)
        selectButton("Quality")
        selectButton("360p · 720 kbps", type: .any)
        _ = try pixel([255, 255, 0], name: "Paused 360p commentary")
        XCTAssertTrue(focused("Play").waitForExistence(timeout: 5), app.debugDescription)
        selectButton("Quality")
        selectButton("180p.*320 kbps.*", type: .any)
        _ = try pixel([0, 255, 255], name: "Paused local 180p rendition")
        XCTAssertTrue(app.buttons["Play"].waitForExistence(timeout: 5), app.debugDescription)
        selectButton("Quality")
        selectButton("Original", type: .any)
        _ = try pixel([255, 0, 254], name: "Restored original edition")
        XCTAssertTrue(focused("Play").waitForExistence(timeout: 5), app.debugDescription)
        selectButton("Playback settings")
        XCTAssertTrue(app.staticTexts["95%"].waitForExistence(timeout: 5), app.debugDescription)
        selectButton("Unmute")
        selectButton("1.0×", type: .any)
        remote.press(.menu)
        XCTAssertTrue(focused("Playback settings").waitForExistence(timeout: 5), app.debugDescription)
        selectButton("Audio and subtitles")
        for (kind, expected) in [("Audio", "10"), ("Subtitle", "-10")] {
            let field = app.textFields[kind + " delay (ms)"]
            XCTAssertTrue(field.waitForExistence(timeout: 5), app.debugDescription)
            XCTAssertEqual(field.value as? String, expected)
            selectButton(kind + " delay [(]ms[)] · Reset to zero")
            XCTAssertEqual(field.value as? String, "0")
        }
        remote.press(.menu)
        XCTAssertTrue(focused("Audio and subtitles").waitForExistence(timeout: 5), app.debugDescription)
        selectButton("Danmaku")
        selectButton("Show danmaku", type: .any)
        selectButton("Find comments online")
        selectButton("Match media details")
        selectButton("Network television · TV episode", type: .any)
        XCTAssertTrue(app.staticTexts["1 comment"].waitForExistence(timeout: 10), app.debugDescription)
        checkNavigationIcon("Back")
        selectButton("Back")
        XCTAssertTrue(focused("Find comments online").waitForExistence(timeout: 5), app.debugDescription)
        selectButton("Close")
        XCTAssertTrue(focused("Danmaku").waitForExistence(timeout: 5), app.debugDescription)
        remote.press(.menu)
        let resumed = app.buttons.matching(NSPredicate(format: "hasFocus == YES AND label BEGINSWITH 'Resume playback'")).firstMatch
        XCTAssertTrue(resumed.waitForExistence(timeout: 10), app.debugDescription)
        selectButton("Add to collection")
        // Verify the live directory selection across a rendered frame before
        // issuing the single write. Never repeat Select on a missing receipt.
        selectButton("Coastlines", activate: false)
        let destination = focused("Coastlines")
        XCTAssertTrue(destination.waitForExistence(timeout: 5), app.debugDescription)
        let selection = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
        selection.name = "Collection before adding Network television"
        selection.lifetime = .keepAlways
        add(selection)
        guard destination.exists && destination.isEnabled && destination.hasFocus else {
            XCTFail("Collection focus changed before Select. \(app.debugDescription)")
            return
        }
        remote.press(.select)
        let saved = app.staticTexts.matching(NSPredicate(format: "label BEGINSWITH 'Added to collection.' AND label ENDSWITH 'Coastlines'")).firstMatch
        XCTAssertTrue(saved.waitForExistence(timeout: 10), app.debugDescription)
        remote.press(.menu)
        XCTAssertTrue(app.buttons["Add to collection"].waitForExistence(timeout: 5), app.debugDescription)
        selectButton("Edit metadata")
        selectButton("Original title", type: .textField)
        XCTAssertTrue(app.keyboards.firstMatch.waitForExistence(timeout: 15), app.debugDescription)
        app.typeText("Seaside")
        remote.press(.menu)
        XCTAssertTrue(app.keyboards.firstMatch.waitForNonExistence(timeout: 8), app.debugDescription)
        selectButton("Metadata settings", type: .any)
        selectButton("Lock metadata", type: .any)
        XCTAssertTrue(app.staticTexts["Review changes"].waitForExistence(timeout: 5), app.debugDescription)
        selectButton("Apply to this section")
        XCTAssertTrue(app.staticTexts["Section saved. Other changes are still pending."].waitForExistence(timeout: 10), app.debugDescription)
        XCTAssertTrue(focused("Original title").waitForExistence(timeout: 5), app.debugDescription)
        XCTAssertFalse(app.buttons["Apply changes"].exists)
        XCTAssertFalse(app.buttons["Apply to this section"].exists)
        remote.press(.menu)
        XCTAssertTrue(focused("Continue editing").waitForExistence(timeout: 5), app.debugDescription)
        remote.press(.select)
        XCTAssertTrue(app.buttons["Continue editing"].waitForNonExistence(timeout: 5), app.debugDescription)
        remote.press(.menu)
        XCTAssertTrue(focused("Continue editing").waitForExistence(timeout: 5), app.debugDescription)
        remote.press(.down)
        XCTAssertTrue(focused("Apply changes").waitForExistence(timeout: 5), app.debugDescription)
        remote.press(.select)
        XCTAssertTrue(resumed.waitForExistence(timeout: 15), app.debugDescription)
        selectButton("Save offline")
        XCTAssertTrue(app.buttons["Play offline"].waitForExistence(timeout: 60), app.debugDescription)
        app.terminate()
        openLibrary()
        selectButton("Downloads")
        selectButton("Play offline")
        _ = try pixel([255, 0, 254], name: "Offline resume after relaunch")
        remote.press(.playPause)
        XCTAssertTrue(app.buttons["Play"].waitForExistence(timeout: 5), app.debugDescription)
        for seconds in ["0:2[0-9]", "0:1[0-9]"] {
            selectButton("Back 10 s")
            let clock = app.staticTexts.matching(NSPredicate(format: "label MATCHES %@", seconds)).firstMatch
            XCTAssertTrue(clock.waitForExistence(timeout: 10), app.debugDescription)
        }
        _ = try pixel([0, 255, 0], name: "Paused offline seek")
        // Terminate on the paused frame without a normal player dismissal.
        app.terminate()
        openLibrary()
        selectButton("Downloads")
        selectButton("Play offline")
        let resumedClock = app.staticTexts.matching(NSPredicate(format: "label MATCHES '0:1[0-9]'")).firstMatch
        XCTAssertTrue(resumedClock.waitForExistence(timeout: 10), app.debugDescription)
        _ = try pixel([0, 255, 0], name: "Paused offline seek after relaunch")
        remote.press(.menu)
        XCTAssertTrue(app.buttons["Play offline"].waitForExistence(timeout: 10), app.debugDescription)
        selectButton("Remove download")
        XCTAssertTrue(focused("Keep download").waitForExistence(timeout: 5), app.debugDescription)
        remote.press(.down)
        XCTAssertTrue(focused("Remove download").waitForExistence(timeout: 5), app.debugDescription)
        remote.press(.select)
        XCTAssertTrue(app.staticTexts["No downloads for this account."].waitForExistence(timeout: 10), app.debugDescription)
        app.terminate()
        openLibrary()
        selectButton("Library")
        selectButton("Collections")
        selectButton("Coastlines")
        selectButton("Remove from collection")
        XCTAssertTrue(app.staticTexts["Remove this item from the collection? It will stay in the library."].waitForExistence(timeout: 5), app.debugDescription)
        selectButton("Cancel")
        selectButton("Remove from collection")
        selectButton("Remove")
        XCTAssertTrue(app.staticTexts["No items in this collection are visible."].waitForExistence(timeout: 10), app.debugDescription)
        selectButton("Delete collection")
        XCTAssertTrue(focused("Cancel").waitForExistence(timeout: 5), app.debugDescription)
        remote.press(.menu)
        XCTAssertTrue(app.staticTexts["No items in this collection are visible."].waitForExistence(timeout: 10), app.debugDescription)
        selectButton("Delete collection")
        XCTAssertTrue(focused("Cancel").waitForExistence(timeout: 5), app.debugDescription)
        selectButton("Delete")
        XCTAssertTrue(app.staticTexts["No collections yet."].waitForExistence(timeout: 10), app.debugDescription)
        app.terminate()
        openLibrary()
        selectButton("Library")
        selectButton("Your playlists")
        selectButton("Double bill")
        selectButton("Playlist settings")
        selectButton("Everyone on this server can view", type: .any)
        selectButton("Taylor · Can edit", type: .any)
        selectButton("Save")
        XCTAssertTrue(app.staticTexts["Review sharing changes"].waitForExistence(timeout: 10), app.debugDescription)
        remote.press(.menu)
        XCTAssertTrue(app.staticTexts["Playlist settings"].waitForExistence(timeout: 10), app.debugDescription)
        remote.press(.menu)
        XCTAssertTrue(app.staticTexts["Discard your changes?"].waitForExistence(timeout: 10), app.debugDescription)
        XCTAssertTrue(focused("Cancel").waitForExistence(timeout: 5), app.debugDescription)
        remote.press(.menu)
        selectButton("Save")
        XCTAssertTrue(app.staticTexts["Taylor · Default → Can edit"].waitForExistence(timeout: 10), app.debugDescription)
        selectButton("Cancel")
        selectButton("Save")
        XCTAssertTrue(app.staticTexts["Taylor · Default → Can edit"].waitForExistence(timeout: 10), app.debugDescription)
        selectButton("Save")
        XCTAssertTrue(app.staticTexts["Playlist settings saved."].waitForExistence(timeout: 10), app.debugDescription)
        remote.press(.menu)
        selectButton("Matinee")
        XCTAssertFalse(app.buttons["Playlist settings"].exists)
        selectButton("Play on another device · 2 · Sunset")
        XCTAssertTrue(app.staticTexts["Lounge screen · Projector"].waitForExistence(timeout: 10), app.debugDescription)
        selectButton("Play from here")
        XCTAssertTrue(app.staticTexts["Play queue · 2 / 2"].waitForExistence(timeout: 10), app.debugDescription)
        selectButton("Stop")
        XCTAssertTrue(app.buttons["Stop"].waitForNonExistence(timeout: 10), app.debugDescription)
        remote.press(.menu)
        selectButton("Play from here · 1 · Hillside")
        XCTAssertTrue(focused("Pause").waitForExistence(timeout: 15), app.debugDescription)
        _ = try pixel([0, 255, 0], name: "Playlist opening")
        remote.press(.playPause)
        XCTAssertTrue(focused("Play").waitForExistence(timeout: 5), app.debugDescription)
        remote.press(.right)
        XCTAssertTrue(focused("Forward 30 s").waitForExistence(timeout: 5), app.debugDescription)
        remote.press(.right)
        XCTAssertTrue(focused("Next video in playlist").waitForExistence(timeout: 5), app.debugDescription)
        remote.press(.select)
        XCTAssertTrue(focused("Pause").waitForExistence(timeout: 15), app.debugDescription)
        _ = try pixel([255, 0, 254], name: "Playlist resume")
        remote.press(.playPause)
        XCTAssertTrue(focused("Play").waitForExistence(timeout: 5), app.debugDescription)
        XCTAssertFalse(app.buttons["Next video in playlist"].exists)
        remote.press(.menu)
        XCTAssertTrue(app.buttons["Add to collection"].waitForExistence(timeout: 10), app.debugDescription)
        app.terminate()
        openLibrary()
    }

    @MainActor
    func testMusicPlaysBothDiscsAndPausesTheSecondTrack() {
        continueAfterFailure = false
        let remote = XCUIRemote.shared
        func preview(_ time: String, chapter: String = "") {
            let seek = app.descendants(matching: .any).matching(NSPredicate(
                format: "hasFocus == YES AND label == 'Seek' AND value CONTAINS %@", time)).firstMatch
            XCTAssertTrue(seek.waitForExistence(timeout: 5), app.debugDescription)
            if !chapter.isEmpty { XCTAssertTrue((seek.value as? String)?.contains(chapter) == true, app.debugDescription) }
        }
        func checkRate(_ rate: String) {
            let selected = app.descendants(matching: .any).matching(NSPredicate(
                format: "label == %@ AND (value == '1' OR value MATCHES '(?:.*, )?checked')", rate)).firstMatch
            XCTAssertTrue(selected.waitForExistence(timeout: 5), app.debugDescription)
        }
        openLibrary()
        selectButton("Music")
        // tvOS exposes the selectable shelf tabs as Other, and the rows as buttons.
        selectButton("Genres", type: .other)
        selectButton("Chamber music")
        let genreTrack = app.buttons.matching(NSPredicate(format: "label BEGINSWITH %@", "Coda · Studio Quartet · Two rooms · ")).firstMatch
        XCTAssertTrue(genreTrack.waitForExistence(timeout: 20), app.debugDescription)
        XCTAssertFalse(app.buttons.matching(NSPredicate(format: "label BEGINSWITH %@", "Prelude · ")).firstMatch.exists)
        selectButton("Artists", type: .other)
        selectButton("Studio Quartet")
        selectButton("Two rooms · Studio Quartet")
        XCTAssertTrue(app.descendants(matching: .any).matching(NSPredicate(format: "label == 'Disc 2'")).firstMatch
            .waitForExistence(timeout: 10), app.debugDescription)
        selectButton("Play album")
        XCTAssertTrue(app.staticTexts["Coda · Studio Quartet"].waitForExistence(timeout: 20), app.debugDescription)
        let queue = app.descendants(matching: .any).matching(NSPredicate(format: "label == %@", "Queue (2)")).firstMatch
        XCTAssertTrue(queue.waitForExistence(timeout: 5), app.debugDescription)
        let clock = app.staticTexts.matching(NSPredicate(format: "label MATCHES %@", #"(?:0:(?:0[1-9]|[1-5]\d)|1:[0-5]\d) / 2:00"#)).firstMatch
        XCTAssertTrue(clock.waitForExistence(timeout: 10), app.debugDescription)
        selectButton("Pause")
        XCTAssertTrue(focused("Play").waitForExistence(timeout: 5), app.debugDescription)
        selectButton("Minimize player")
        XCTAssertTrue(focused("Coda").waitForExistence(timeout: 5), app.debugDescription)
        XCTAssertFalse(app.descendants(matching: .any)["Seek"].firstMatch.exists)
        selectButton("Lyrics")
        selectButton("Quiet room")
        XCTAssertTrue(app.staticTexts["0:25 / 2:00"].waitForExistence(timeout: 5), app.debugDescription)
        selectButton(#"Queue \(2\)"#)
        XCTAssertTrue(app.buttons["Remove from queue"].firstMatch.waitForExistence(timeout: 5), app.debugDescription)
        selectButton("Playback settings")
        selectButton("Player volume −5%")
        XCTAssertTrue(app.staticTexts["95%"].waitForExistence(timeout: 5), app.debugDescription)
        selectButton("Mute")
        XCTAssertTrue(app.buttons["Unmute"].waitForExistence(timeout: 5), app.debugDescription)
        selectButton("1[.]5×", type: .any)
        checkRate("1.5×")
        remote.press(.menu)
        XCTAssertTrue(focused("Playback settings").waitForExistence(timeout: 5), app.debugDescription)
        selectButton("Play", activate: false)
        cycleForeground()
        XCTAssertTrue(app.staticTexts["0:25 / 2:00"].waitForExistence(timeout: 10), app.debugDescription)
        XCTAssertTrue(app.descendants(matching: .any)["Seek"].firstMatch.waitForExistence(timeout: 10), app.debugDescription)
        XCTAssertTrue(focused("Play").waitForExistence(timeout: 5), app.debugDescription)
        selectButton("Playback settings")
        XCTAssertTrue(app.staticTexts["95%"].waitForExistence(timeout: 5), app.debugDescription)
        XCTAssertTrue(app.buttons["Unmute"].waitForExistence(timeout: 5), app.debugDescription)
        checkRate("1.5×")
        remote.press(.menu)
        XCTAssertTrue(focused("Playback settings").waitForExistence(timeout: 5), app.debugDescription)
        selectButton("Play", activate: false)
        remote.press(.up)
        preview("0:25")
        remote.press(.right)
        preview("0:30")
        remote.press(.menu)
        XCTAssertTrue(focused("Play").waitForExistence(timeout: 5), app.debugDescription)
        XCTAssertTrue(app.staticTexts["0:25 / 2:00"].exists, app.debugDescription)
        // Files closes the server session. Edit the persisted queue cue
        // independently of the live gapless decoder exercised above.
        selectButton("Minimize player")
        selectButton("Files")
        selectButton("Media library")
        selectButton(#"Queue \(2\)"#)
        XCTAssertTrue(app.staticTexts["0:25 / 2:00"].waitForExistence(timeout: 5), app.debugDescription)
        XCTAssertFalse(app.buttons["Playback settings"].exists)
        selectButton("Play", activate: false)
        for forward in [true, false] {
            let start = forward ? "0:25" : "0:30", target = forward ? "0:30" : "0:25"
            remote.press(.up)
            preview(start)
            remote.press(forward ? .right : .left)
            preview(target)
            XCTAssertTrue(app.staticTexts[start + " / 2:00"].exists, app.debugDescription)
            remote.press(.select)
            XCTAssertTrue(focused("Play").waitForExistence(timeout: 5), app.debugDescription)
            XCTAssertTrue(app.staticTexts[target + " / 2:00"].waitForExistence(timeout: 5), app.debugDescription)
        }
        remote.press(.up)
        preview("0:25")
        remote.press(.up)
        XCTAssertTrue(focused("Back").waitForExistence(timeout: 5), app.debugDescription)
        selectButton("Back")
        selectButton("Studio Quartet")
        selectButton("Two rooms · Studio Quartet")
        selectButton("Stop playback")
        let stopped = XCTNSPredicateExpectation(predicate: NSPredicate(format: "exists == false"), object: app.buttons["Stop playback"])
        XCTAssertEqual(XCTWaiter.wait(for: [stopped], timeout: 5), .completed, app.debugDescription)
        XCTAssertTrue(app.buttons["Play album"].exists, app.debugDescription)
        selectButton("Audiobooks", type: .any)
        selectButton("Tidal Reading · 0:27 / 2:00")
        selectButton("Pause")
        XCTAssertTrue(focused("Play").waitForExistence(timeout: 5), app.debugDescription)
        selectButton("Skip intro")
        XCTAssertTrue(app.staticTexts["0:54 / 2:00"].waitForExistence(timeout: 5), app.debugDescription)
        XCTAssertTrue(focused("Play").waitForExistence(timeout: 5), app.debugDescription)
        for commit in [false, true] {
            remote.press(.up)
            preview("0:54", chapter: "Arrival")
            for _ in 0..<(commit ? 2 : 4) { remote.press(.right) }
            preview(commit ? "1:04" : "1:14", chapter: commit ? "Arrival" : "Return")
            XCTAssertTrue(app.staticTexts["0:54 / 2:00"].exists, app.debugDescription)
            remote.press(commit ? .select : .menu)
            XCTAssertTrue(focused("Play").waitForExistence(timeout: 5), app.debugDescription)
            let time = commit ? "1:04 / 2:00" : "0:54 / 2:00"
            XCTAssertTrue(app.staticTexts[time].waitForExistence(timeout: 5), app.debugDescription)
        }
        selectButton("Chapters")
        selectButton("1:10 · Return", type: .any)
        XCTAssertTrue(app.staticTexts["1:10 / 2:00"].waitForExistence(timeout: 5), app.debugDescription)
        selectButton("Playback settings")
        XCTAssertTrue(app.staticTexts["100%"].waitForExistence(timeout: 5), app.debugDescription)
        XCTAssertTrue(app.buttons["Mute"].waitForExistence(timeout: 5), app.debugDescription)
        checkRate("1.0×")
        selectButton("1[.]5×", type: .any)
        checkRate("1.5×")
        remote.press(.menu)
        XCTAssertTrue(focused("Playback settings").waitForExistence(timeout: 5), app.debugDescription)
        selectButton("Sleep timer")
        selectButton("15 min", type: .any)
        selectButton("Sleep timer · 15 min")
        selectButton("Off", type: .any)
        XCTAssertTrue(app.buttons["Sleep timer"].waitForExistence(timeout: 5), app.debugDescription)
        selectButton("Stop playback")
        let finished = XCTNSPredicateExpectation(predicate: NSPredicate(format: "exists == false"), object: app.buttons["Stop playback"])
        XCTAssertEqual(XCTWaiter.wait(for: [finished], timeout: 5), .completed, app.debugDescription)
    }

    @MainActor
    func testLiveGuideTunesAndManagesARecording() throws {
        continueAfterFailure = false
        let remote = XCUIRemote.shared
        openLibrary()
        selectButton("Live TV")
        checkNavigationIcon("Back")
        checkNavigationIcon("Refresh")
        selectButton("Channel tags")
        selectButton("Coastal stations", type: .any)
        selectButton("Apply")
        XCTAssertTrue(focused("Channel tags").waitForExistence(timeout: 10), app.debugDescription)
        selectButton("Channel tags")
        selectButton("Clear all")
        remote.press(.menu)
        XCTAssertTrue(focused("Channel tags").waitForExistence(timeout: 10), app.debugDescription)
        selectButton("Recommended", type: .any)
        selectButton("Studio broadcast · 7 · Studio TV · .+")
        selectButton("Watch live")
        XCTAssertTrue(focused("Pause").waitForExistence(timeout: 20), app.debugDescription)
        _ = try pixel([0, 255, 255], name: "Live channel")
        remote.press(.playPause)
        XCTAssertTrue(focused("Play").waitForExistence(timeout: 5), app.debugDescription)
        XCTAssertFalse(app.buttons.matching(NSPredicate(format: "label MATCHES %@", #"(Back|Forward) [0-9]+ s"#)).firstMatch.exists)
        exercisePictureInPicture(background: true, live: true)
        _ = try pixel([0, 255, 255], name: "Original live tuner after picture restoration")
        XCTAssertFalse(app.descendants(matching: .any)["Seek"].exists, app.debugDescription)
        remote.press(.menu)
        selectButton("Program recording options")
        selectButton("Record this program")
        XCTAssertTrue(app.staticTexts["Recording scheduled."].waitForExistence(timeout: 10), app.debugDescription)
        selectButton("Recording timers", type: .any)
        selectButton("Studio broadcast · .+")
        selectButton("Cancel recording")
        XCTAssertTrue(focused("Keep recording").waitForExistence(timeout: 5), app.debugDescription)
        remote.press(.select)
        XCTAssertTrue(app.buttons["Confirm cancellation"].waitForNonExistence(timeout: 5), app.debugDescription)
        selectButton("Cancel recording")
        XCTAssertTrue(focused("Keep recording").waitForExistence(timeout: 5), app.debugDescription)
        selectButton("Confirm cancellation")
        XCTAssertTrue(app.staticTexts["No recording timers."].waitForExistence(timeout: 10), app.debugDescription)
        selectButton("Series timers", type: .any)
        selectButton("Studio reruns · .+")
        selectButton("Record on any channel", type: .any)
        selectButton("Record new episodes only", type: .any)
        selectButton("Save timer")
        XCTAssertTrue(app.staticTexts["Recording timer updated."].waitForExistence(timeout: 10), app.debugDescription)
        selectButton("Studio reruns · .+", activate: false)
        selectButton("Recordings", type: .any)
        selectButton("Studio replay · Recorded · Studio TV")
        XCTAssertTrue(focused("Pause").waitForExistence(timeout: 15), app.debugDescription)
        _ = try pixel([255, 0, 254], name: "Recorded show resume")
        remote.press(.playPause)
        XCTAssertTrue(focused("Play").waitForExistence(timeout: 5), app.debugDescription)
        selectButton("Audio and subtitles")
        selectButton("Commentary · French", type: .any)
        selectButton("Off", type: .any)
        selectButton("Search · Subtitle track", type: .textField)
        XCTAssertTrue(app.keyboards.firstMatch.waitForExistence(timeout: 15), app.debugDescription)
        app.typeText("12")
        remote.press(.menu)
        let closed = XCTNSPredicateExpectation(predicate: NSPredicate(format: "exists == false"), object: app.keyboards.firstMatch)
        XCTAssertEqual(XCTWaiter.wait(for: [closed], timeout: 8), .completed, app.debugDescription)
        func row(_ label: String) -> XCUIElement {
            app.descendants(matching: .any).matching(NSPredicate(format: "label == %@", label)).firstMatch
        }
        XCTAssertTrue(row("Clear search").waitForExistence(timeout: 8), app.debugDescription)
        // The second slot has its own search field and still offers Off
        // and Director 5. Check every choice in the filtered slot only.
        let upper = row("Search · Subtitle track").frame.maxY
        let lower = row("Search · Secondary subtitles").frame.minY
        XCTAssertLessThan(upper, lower, app.debugDescription)
        let choices = app.descendants(matching: .any)
            .matching(NSPredicate(format: "label IN %@ OR label BEGINSWITH 'Director '",
                                  ["Off", "Left · English", "Right · French"]))
            .allElementsBoundByIndex
        XCTAssertEqual(choices.filter { $0.frame.midY > upper && $0.frame.midY < lower }.map { $0.label },
                       ["Director 12"], app.debugDescription)
        XCTAssertTrue(choices.contains { $0.label == "Off" && $0.frame.minY > lower }, app.debugDescription)
        remote.press(.menu)
        selectButton("Audio and subtitles")
        XCTAssertTrue(row("Search · Subtitle track").waitForExistence(timeout: 8), app.debugDescription)
        XCTAssertGreaterThan(row("Off").frame.midY, row("Search · Subtitle track").frame.maxY, app.debugDescription)
        XCTAssertLessThan(row("Off").frame.midY, row("Left · English").frame.minY, app.debugDescription)
        XCTAssertLessThan(row("Director 5").frame.midY, row("Search · Secondary subtitles").frame.minY, app.debugDescription)
        remote.press(.menu)
        selectButton("Quality")
        selectButton("360p · 720 kbps", type: .any)
        _ = try pixel([255, 255, 0], name: "Recording commentary in 360p")
        XCTAssertTrue(focused("Play").waitForExistence(timeout: 5), app.debugDescription)
        selectButton("Quality")
        selectButton("Original", type: .any)
        _ = try pixel([255, 0, 254], name: "Restored recording edition")
        XCTAssertTrue(focused("Play").waitForExistence(timeout: 5), app.debugDescription)
        exercisePictureInPicture(background: true)
        _ = try pixel([255, 0, 254], name: "Archived episode after picture restoration")
        remote.press(.menu)
        selectButton("Studio replay · Recorded · Studio TV", activate: false)
        remote.press(.menu)
        let program = app.buttons.matching(NSPredicate(format: "label BEGINSWITH 'Studio broadcast · '")).firstMatch
        XCTAssertTrue(program.waitForExistence(timeout: 10), app.debugDescription)
        remote.press(.menu)
        XCTAssertTrue(focused("Network television").waitForExistence(timeout: 10), app.debugDescription)
    }

    @MainActor
    func testSavingAnHTTPSPhotoRejectsHTMLAndOpensTheDownloadedFile() throws {
        continueAfterFailure = false
        let resource = try XCTUnwrap(Bundle(for: FocusTests.self).url(forResource: "tv-cache-port", withExtension: "txt"))
        let port = try String(contentsOf: resource, encoding: .utf8)
        let remote = XCUIRemote.shared
        openLibrary()
        selectButton("Files")
        for name in ["Login.png", "Cached.png"] {
            XCTAssertTrue(focused("Photo 001.png").waitForExistence(timeout: 15), app.debugDescription)
            selectButton("Add photo")
            selectButton("Photo address", type: .textField)
            XCTAssertTrue(app.keyboards.firstMatch.waitForExistence(timeout: 15), app.debugDescription)
            app.typeText("https://127.0.0.1:\(port)/\(name)")
            remote.press(.menu)
            let closed = XCTNSPredicateExpectation(predicate: NSPredicate(format: "exists == false"), object: app.keyboards.firstMatch)
            XCTAssertEqual(XCTWaiter.wait(for: [closed], timeout: 8), .completed, app.debugDescription)
            selectButton("Save photo")
            if name == "Login.png" {
                let failed = app.descendants(matching: .any).matching(NSPredicate(format: "label == %@", "The download failed.")).firstMatch
                XCTAssertTrue(failed.waitForExistence(timeout: 15), app.debugDescription)
                selectButton("Cancel")
            }
        }
        XCTAssertTrue(focused("Cached.png").waitForExistence(timeout: 15), app.debugDescription)
        remote.press(.select)
        XCTAssertTrue(focused("Back to photos").waitForExistence(timeout: 10), app.debugDescription)
        _ = try pixel([52, 64, 82], name: "Downloaded PNG")
        remote.press(.menu)
        XCTAssertTrue(focused("Cached.png").waitForExistence(timeout: 10), app.debugDescription)
        selectButton("Manage files")
        selectButton("Cached[.]png", type: .any)
        selectButton("Delete")
        XCTAssertTrue(focused("Photo 001.png").waitForExistence(timeout: 15), app.debugDescription)
        XCTAssertFalse(app.descendants(matching: .any)["Cached.png"].exists)
    }

    @MainActor
    func testRemoteNavigatesRecycledPhotosAndRestoresFocus() throws {
        continueAfterFailure = false
        app.launch()
        let remote = XCUIRemote.shared
        XCTAssertTrue(focused("Network television").waitForExistence(timeout: 45), app.debugDescription)
        selectButton("Files")
        XCTAssertTrue(focused("Photo 001.png").waitForExistence(timeout: 15), app.debugDescription)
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
        let photoPixel = try pixel(expected, name: name)
        remote.press(.right)
        XCTAssertTrue(focused("Previous photo").waitForExistence(timeout: 5), app.debugDescription)
        remote.press(.right)
        XCTAssertTrue(focused("Next photo").waitForExistence(timeout: 5), app.debugDescription)
        remote.press(.select)
        let nextName = String(format: "Photo %03d.png", index + 1)
        _ = try pixel([17, 29, 47].map { 35 + ((index + 1) * $0) % 181 }, name: nextName)
        XCTAssertTrue(focused("Next photo").exists, app.debugDescription)
        selectButton("Photo information", type: .any)
        XCTAssertTrue(app.staticTexts["Dimensions"].waitForExistence(timeout: 10), app.debugDescription)
        remote.press(.menu)
        XCTAssertTrue(app.staticTexts["Dimensions"].waitForNonExistence(timeout: 5), app.debugDescription)
        XCTAssertTrue(app.staticTexts[nextName].waitForExistence(timeout: 10), app.debugDescription)
        _ = try pixel([17, 29, 47].map { 35 + ((index + 1) * $0) % 181 }, name: "After closing photo information")
        remote.press(.menu)
        XCTAssertTrue(app.wait(for: .runningForeground, timeout: 5))
        XCTAssertTrue(focused(nextName).waitForExistence(timeout: 10), app.debugDescription)
        remote.press(.left)
        XCTAssertTrue(focused(name).waitForExistence(timeout: 5))
        remote.press(.up)
        XCTAssertTrue(focused(String(format: "Photo %03d.png", index - 4)).waitForExistence(timeout: 5))
        print("Opened \(name) with center pixel \(photoPixel) and restored focus to \(nextName)")
        remote.press(.menu)
        XCTAssertTrue(focused("Network television").waitForExistence(timeout: 15), app.debugDescription)
        remote.press(.menu)
        XCTAssertTrue(app.wait(for: .runningBackground, timeout: 5)
                      || app.wait(for: .runningBackgroundSuspended, timeout: 5))
    }

    @MainActor
    func testRemotePausesSeeksAndClosesMetalPlayback() throws {
        continueAfterFailure = false
        app.launch()
        let remote = XCUIRemote.shared
        XCTAssertTrue(focused("Network television").waitForExistence(timeout: 45), app.debugDescription)
        selectButton("Files")
        XCTAssertTrue(focused("Photo 001.png").waitForExistence(timeout: 15), app.debugDescription)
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
        XCTAssertTrue(focused("Play").waitForExistence(timeout: 5), app.debugDescription)
        let green = try pixel([0, 255, 0], name: "Paused video")
        try exerciseLocalComments()
        for commit in [false, true] {
            remote.press(.up)
            XCTAssertTrue(focused("Seek").waitForExistence(timeout: 5), app.debugDescription)
            for _ in 0..<6 { remote.press(.right) }
            let preview = app.descendants(matching: .any).matching(NSPredicate(
                format: "hasFocus == YES AND label == 'Seek' AND value CONTAINS 'Finale'")).firstMatch
            XCTAssertTrue(preview.waitForExistence(timeout: 5), app.debugDescription)
            try checkSeekThumbnail()
            remote.press(commit ? .select : .menu)
            XCTAssertTrue(focused("Play").waitForExistence(timeout: 5), app.debugDescription)
            _ = try pixel(commit ? [255, 0, 254] : [0, 255, 0], name: commit ? "Seek commit" : "Seek cancel")
        }
        remote.press(.up)
        XCTAssertTrue(focused("Seek").waitForExistence(timeout: 5), app.debugDescription)
        for _ in 0..<6 { remote.press(.left) }
        remote.press(.select)
        XCTAssertTrue(focused("Play").waitForExistence(timeout: 5), app.debugDescription)
        _ = try pixel([0, 255, 0], name: "Seek restored")
        func focusTracksFromPlay() {
            remote.press(.up)
            XCTAssertTrue(focused("Seek").waitForExistence(timeout: 5), app.debugDescription)
            remote.press(.down)
            XCTAssertTrue(focused("Play").waitForExistence(timeout: 5), app.debugDescription)
            selectButton("Audio and subtitles", activate: false)
        }
        focusTracksFromPlay()
        remote.press(.playPause)
        XCTAssertTrue(app.buttons["Pause"].waitForExistence(timeout: 5), app.debugDescription)
        XCTAssertTrue(focused("Audio and subtitles").exists, app.debugDescription)
        let button = focused("Audio and subtitles").frame
        let point = CGPoint(x: button.midX / app.frame.width, y: button.midY / app.frame.height)
        let start = Date()
        _ = try pixel([0, 255, 0], name: "Video under idle controls", x: point.x, y: point.y)
        XCTAssertLessThan(Date().timeIntervalSince(start), 7)
        RunLoop.current.run(until: Date().addingTimeInterval(0.5))
        _ = try pixel([0, 255, 0], name: "Controls stay hidden", x: point.x, y: point.y)
        XCTAssertFalse(app.buttons["Audio and subtitles"].exists, app.debugDescription)
        remote.press(.select)
        XCTAssertTrue(focused("Pause").waitForExistence(timeout: 5), app.debugDescription)
        remote.press(.playPause)
        XCTAssertTrue(focused("Play").waitForExistence(timeout: 5), app.debugDescription)
        focusTracksFromPlay()
        func openMenu(first: String, second: String) {
            remote.press(.select)
            let entry = app.descendants(matching: .any).matching(NSPredicate(
                format: "hasFocus == YES AND label IN %@", ["Close", first, second])).firstMatch
            XCTAssertTrue(entry.waitForExistence(timeout: 5), app.debugDescription)
            if entry.label != "Close" {
                if entry.label == second {
                    remote.press(.up)
                    XCTAssertTrue(focused(first).waitForExistence(timeout: 5))
                }
                remote.press(.up)
            }
            XCTAssertTrue(focused("Close").waitForExistence(timeout: 5), app.debugDescription)
        }
        func below(_ label: String) -> XCUIElement {
            remote.press(.down)
            let choice = focused(label)
            XCTAssertTrue(choice.waitForExistence(timeout: 5), app.debugDescription)
            return choice
        }
        func selectTrack(_ choice: XCUIElement) {
            remote.press(.select)
            let checked = XCTNSPredicateExpectation(predicate: NSPredicate { _, _ in
                (choice.value as? String)?.components(separatedBy: ", ").contains("checked") == true
            }, object: choice)
            XCTAssertEqual(XCTWaiter.wait(for: [checked], timeout: 5), .completed, app.debugDescription)
        }
        remote.press(.left)
        XCTAssertTrue(focused("Chapters").waitForExistence(timeout: 5), app.debugDescription)
        remote.press(.up)
        XCTAssertTrue(focused("Seek").waitForExistence(timeout: 5), app.debugDescription)
        _ = below("Play")
        selectButton("Chapters", activate: false)
        for (chapter, color) in [("Finale", [255, 0, 254]), ("Opening", [0, 255, 0])] {
            openMenu(first: "0:00 · Opening", second: "0:30 · Finale")
            _ = below("0:00 · Opening")
            if chapter == "Finale" { _ = below("0:30 · Finale") }
            remote.press(.select)
            XCTAssertTrue(focused("Chapters").waitForExistence(timeout: 5), app.debugDescription)
            XCTAssertTrue(app.buttons["Play"].exists, app.debugDescription)
            _ = try pixel(color, name: chapter)
        }
        remote.press(.right)
        XCTAssertTrue(focused("Audio and subtitles").waitForExistence(timeout: 5), app.debugDescription)
        openMenu(first: "Main · English", second: "Commentary · French")
        _ = below("Main · English")
        selectTrack(below("Commentary · French"))
        _ = below("Off")
        _ = below("Left · English")
        selectTrack(below("Right · French"))
        remote.press(.menu)
        XCTAssertTrue(focused("Audio and subtitles").waitForExistence(timeout: 5), app.debugDescription)
        _ = try pixel([0, 0, 255], name: "French subtitles", x: 240 / 320, y: 32 / 180)
        exercisePictureInPicture(background: true)
        _ = try pixel([0, 0, 255], name: "French subtitles after picture restoration", x: 240 / 320, y: 32 / 180)
        cycleForeground()
        XCTAssertTrue(app.buttons["Play"].waitForExistence(timeout: 5), app.debugDescription)
        _ = try pixel([0, 0, 255], name: "Restored French subtitles", x: 240 / 320, y: 32 / 180)
        selectButton("Audio and subtitles", activate: false)
        openMenu(first: "Main · English", second: "Commentary · French")
        _ = below("Main · English")
        let commentary = below("Commentary · French")
        XCTAssertTrue((commentary.value as? String)?.components(separatedBy: ", ").contains("checked") == true, app.debugDescription)
        selectTrack(below("Off"))
        remote.press(.menu)
        XCTAssertTrue(focused("Audio and subtitles").waitForExistence(timeout: 5), app.debugDescription)
        _ = try pixel([0, 255, 0], name: "Subtitles off", x: 240 / 320, y: 32 / 180)
        remote.press(.up)
        XCTAssertTrue(focused("Seek").waitForExistence(timeout: 5), app.debugDescription)
        _ = below("Play")
        remote.press(.left)
        XCTAssertTrue(focused("Back 5 s").waitForExistence(timeout: 5))
        checkNavigationIcon("Back 5 s")
        remote.press(.right)
        XCTAssertTrue(focused("Play").waitForExistence(timeout: 5))
        checkNavigationIcon("Play")
        remote.press(.right)
        XCTAssertTrue(focused("Forward 5 s").waitForExistence(timeout: 5))
        checkNavigationIcon("Forward 5 s")
        for _ in 0..<6 { remote.press(.select) }
        let magenta = try pixel([255, 0, 254], name: "Paused seek")
        remote.press(.right)
        XCTAssertTrue(focused("Statistics").waitForExistence(timeout: 5))
        remote.press(.select)
        let stats = app.staticTexts.matching(NSPredicate(format: "label CONTAINS 'gpu-next' AND label CONTAINS 'h264'")).firstMatch
        XCTAssertTrue(stats.waitForExistence(timeout: 5), app.debugDescription)
        print("Metal playback: \(green), paused seek: \(magenta), \(stats.label)")
        remote.press(.left)
        XCTAssertTrue(focused("Forward 5 s").waitForExistence(timeout: 5))
        let picture = AVPictureInPictureController.isPictureInPictureSupported()
        if picture {
            for _ in 0..<4 { remote.press(.select) }
            selectButton("Picture in picture", type: .any)
            let button = app.descendants(matching: .any).matching(NSPredicate(format: "label == 'Picture in picture'")).firstMatch
            waitForPicture(button, active: true)
            let samples = app.staticTexts.matching(NSPredicate(format: "label CONTAINS 'avsamplebuffer' AND label CONTAINS 'h264'")).firstMatch
            XCTAssertTrue(samples.waitForExistence(timeout: 10), app.debugDescription)
            selectButton("Forward 5 s", activate: false)
        }
        remote.press(.playPause)
        XCTAssertTrue(app.buttons["Pause"].waitForExistence(timeout: 5))
        XCTAssertTrue(focused("Forward 5 s").exists, app.debugDescription)
        if !picture { for _ in 0..<6 { remote.press(.select) } }
        XCTAssertTrue(app.buttons["Replay"].waitForExistence(timeout: picture ? 18 : 10), app.debugDescription)
        if picture {
            XCTAssertTrue(stats.waitForExistence(timeout: 10), app.debugDescription)
            XCTAssertTrue(app.buttons["Replay"].exists, app.debugDescription)
        }
        remote.press(.playPause)
        XCTAssertTrue(app.buttons["Pause"].waitForExistence(timeout: 5))
        _ = try pixel([0, 255, 0], name: "Replayed video")
        XCTAssertTrue(focused("Forward 5 s").exists, app.debugDescription)
        remote.press(.menu)
        XCTAssertTrue(app.wait(for: .runningForeground, timeout: 5))
        XCTAssertTrue(focused(title).waitForExistence(timeout: 10), app.debugDescription)

        selectButton("Video samples[.]mkv")
        XCTAssertTrue(focused("Pause").waitForExistence(timeout: 15), app.debugDescription)
        remote.press(.select)
        XCTAssertTrue(focused("Play").waitForExistence(timeout: 5), app.debugDescription)
        selectButton("Audio and subtitles")
        selectButton("Right · French", type: .any)
        remote.press(.menu)
        XCTAssertTrue(focused("Audio and subtitles").waitForExistence(timeout: 5), app.debugDescription)
        _ = try pixel([0, 0, 255], name: "Software movie with subtitles", x: 240 / 320, y: 32 / 180)
        exercisePictureInPicture(background: false, codec: "ffv1")
        _ = try pixel([0, 0, 255], name: "Restored software movie with subtitles", x: 240 / 320, y: 32 / 180)
        remote.press(.menu)
        XCTAssertTrue(focused("Video samples.mkv").waitForExistence(timeout: 10), app.debugDescription)
    }
}
