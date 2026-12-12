import UIKit
import Vision
import XCTest

final class SafariTests: XCTestCase {
    @MainActor
    func testPlayTwentyTitles() throws {
        continueAfterFailure = false
        let family = UIDevice.current.userInterfaceIdiom == .pad ? "iPad" : "iPhone"
        let url = try XCTUnwrap(URL(string: "https://127.0.0.1:17853/scenario?device=\(family)"))
        let safari = XCUIApplication(bundleIdentifier: "com.apple.mobilesafari")
        safari.activate()
        let playback = safari.buttons.matching(NSPredicate(
            format: "label IN %@", ["Loading player", "Play twenty titles"])).firstMatch
        let launch = safari.links["Open playback test"].firstMatch
        let deadline = Date().addingTimeInterval(18)
        var tappedLaunch = false
        repeat {
            dismissSafariTip(in: safari)
            if playback.exists { break }
            // WebKit can expose the outgoing link until the next page's accessibility tree arrives.
            if !tappedLaunch && launch.exists && launch.isHittable {
                launch.tap()
                tappedLaunch = true
            }
        } while !playback.waitForExistence(timeout: 1) && Date() < deadline
        if !playback.exists {
            let address = safari.textFields["Address"].firstMatch
            XCTAssertTrue(address.waitForExistence(timeout: 10), safari.debugDescription)
            dismissSafariTip(in: safari)
            // The compact tab bar exposes a visible address label that cannot be scrolled via AX.
            let area = address.frame.intersection(safari.frame)
            XCTAssertFalse(area.isNull || area.isEmpty || area.isInfinite, safari.debugDescription)
            safari.coordinate(withNormalizedOffset: .zero).withOffset(CGVector(
                dx: area.midX - safari.frame.minX, dy: area.midY - safari.frame.minY)).tap()
            dismissKeyboardTutorial(in: safari)
            let clear = safari.buttons.matching(NSPredicate(format: "label MATCHES[c] 'Clear( text)?'")).firstMatch
            if clear.exists && clear.isHittable { clear.tap() }
            safari.typeText(url.absoluteString + "\n")
        }
        playTwenty(in: safari)

        let share = safari.buttons.matching(NSPredicate(format: "label BEGINSWITH[c] 'Share'")).firstMatch
        if !share.exists || !share.isHittable { safari.buttons["More"].tap() }
        XCTAssertTrue(share.waitForExistence(timeout: 10), safari.debugDescription)
        share.tap()
        let addToHome = safari.descendants(matching: .any).matching(NSPredicate(format: "label == 'Add to Home Screen'")).firstMatch
        let activities = safari.collectionViews["activityCollectionView"].firstMatch
        let panel = safari.otherElements["ShareSheet.RemoteContainerView"].firstMatch
        let moreLabel = NSPredicate(format: "label IN %@", ["More", "More…", "More...", "View More", "More Actions"])
        let moreActions = activities.cells.matching(identifier: "actionGroupCell")
            .containing(moreLabel).firstMatch
        var expandedActions = false
        if !addToHome.waitForExistence(timeout: 2) || !addToHome.isHittable {
            if moreActions.waitForExistence(timeout: 5) && moreActions.isHittable {
                moreActions.tap()
                expandedActions = true
            } else if family == "iPad" {
                let more = safari.descendants(matching: .any).matching(moreLabel)
                if let action = more.allElementsBoundByIndex.first(where: { $0.isHittable }) {
                    action.tap()
                    expandedActions = true
                }
            }
        }
        var visibleAdd: XCUICoordinate?
        for _ in 0..<5 {
            if addToHome.exists && addToHome.isHittable { break }
            let actions = visibleShareActions(in: panel)
            visibleAdd = actions.home
            if visibleAdd != nil { break }
            if !expandedActions, let action = actions.more {
                action.tap()
                expandedActions = true
                continue
            }
            let containers = [activities, safari.popovers.firstMatch, safari.sheets.firstMatch, safari.menus.firstMatch]
            if let list = containers.first(where: { $0.exists && $0.isHittable }) {
                list.swipeUp()
            } else if family == "iPhone" {
                safari.swipeUp()
            } else {
                // Swiping the page outside an iPad share popover dismisses it.
                break
            }
        }
        let home = XCUIApplication(bundleIdentifier: "com.apple.springboard")
        if addToHome.exists && addToHome.isHittable {
            addToHome.tap()
        } else {
            try XCTUnwrap(visibleAdd ?? visibleShareActions(in: panel).home,
                          safari.debugDescription + "\n" + home.debugDescription).tap()
        }
        let name = safari.textFields.matching(NSPredicate(format: "value == 'MM Playback'")).firstMatch
        let webApp = safari.switches["Open as Web App"].firstMatch
        XCTAssertTrue(name.waitForExistence(timeout: 10) || webApp.exists, safari.debugDescription)
        dismissKeyboardTutorial(in: safari)
        if webApp.exists && webApp.isHittable && webApp.value as? String == "0" { webApp.tap() }
        let add = safari.buttons["Add"].firstMatch
        XCTAssertTrue(add.waitForExistence(timeout: 10) && add.isHittable && add.isEnabled, safari.debugDescription)
        add.tap()
        // SpringBoard can take several seconds to register the web app while Safari animates the sheet away.
        let dismissed = XCTNSPredicateExpectation(predicate: NSPredicate { _, _ in
            safari.state != .runningForeground || !add.exists || !add.isHittable
        }, object: nil)
        XCTAssertEqual(XCTWaiter.wait(for: [dismissed], timeout: 45), .completed, safari.debugDescription)
        let icon = home.icons["MM Playback"].firstMatch
        if !icon.waitForExistence(timeout: 3) { XCUIDevice.shared.press(.home) }
        for _ in 0..<4 {
            if icon.exists && icon.isHittable { break }
            home.swipeLeft()
        }
        XCTAssertTrue(icon.exists && icon.isHittable, home.debugDescription)
        let installed = XCUIApplication(bundleIdentifier: "com.apple.webapp")
        let opened = Date()
        icon.tap()
        // SpringBoard starts a separate WebKit process for the installed app.
        // Its launch view has no accessible page or buttons yet.
        XCTAssertTrue(installed.wait(for: .runningForeground, timeout: 60), installed.debugDescription)
        let firstControl = installed.buttons.matching(NSPredicate(
            format: "label IN %@", ["Loading player", "Play twenty titles"])).firstMatch
        XCTAssertTrue(firstControl.waitForExistence(timeout: 120), installed.debugDescription)
        print("Home Screen player exposed its first control after \(Date().timeIntervalSince(opened)) seconds")
        playTwenty(in: installed, playReceiver: true)
    }

    // Safari can expose only the remote share panel even while its actions are visible.
    @MainActor
    private func visibleShareActions(in panel: XCUIElement) -> (home: XCUICoordinate?, more: XCUICoordinate?) {
        guard panel.exists, !panel.frame.isEmpty, let image = panel.screenshot().image.cgImage else { return (nil, nil) }
        let request = VNRecognizeTextRequest()
        request.recognitionLanguages = ["en-US"]
        do { try VNImageRequestHandler(cgImage: image, options: [:]).perform([request]) }
        catch { return (nil, nil) }
        let labels = (request.results ?? []).compactMap { observation -> (text: String, box: CGRect)? in
            guard let text = observation.topCandidates(1).first?.string else { return nil }
            return (text, observation.boundingBox)
        }
        func coordinate(_ matches: [(text: String, box: CGRect)]) -> XCUICoordinate? {
            guard matches.count == 1, let box = matches.first?.box else { return nil }
            return panel.coordinate(withNormalizedOffset: CGVector(dx: box.midX, dy: 1 - box.midY))
        }
        // The app-sharing row also has a More button. The actions row contains Copy.
        let more = labels.filter { item in
            item.text == "More" && labels.contains { $0.text == "Copy" && ($0.box.minY...$0.box.maxY).contains(item.box.midY) }
        }
        return (coordinate(labels.filter { $0.text == "Add to Home Screen" }), coordinate(more))
    }

    @MainActor
    private func dismissKeyboardTutorial(in app: XCUIApplication) {
        let home = XCUIApplication(bundleIdentifier: "com.apple.springboard")
        for owner in [app, home] {
            for next in owner.buttons.matching(identifier: "Continue").allElementsBoundByIndex {
                let area = next.frame.intersection(owner.frame)
                guard !area.isNull, !area.isInfinite, area.width > 20, area.height > 15 else { continue }
                // During the keyboard's first-run animation XCTest can expose a button without an activation point.
                owner.coordinate(withNormalizedOffset: .zero).withOffset(CGVector(
                    dx: area.midX - owner.frame.minX, dy: area.midY - owner.frame.minY)).tap()
                return
            }
        }
    }

    @MainActor
    private func dismissSafariTip(in app: XCUIApplication) {
        let closeTip = app.buttons.matching(NSPredicate(format: "identifier == 'xmark.circle.fill' AND label == 'Close'")).firstMatch
        if closeTip.exists && closeTip.isHittable { closeTip.tap() }
    }

    @MainActor
    private func startPlayback(_ title: String, in app: XCUIApplication) {
        let button = app.buttons[title].firstMatch
        let deadline = Date().addingTimeInterval(60)
        var started = false
        repeat {
            dismissSafariTip(in: app)
            if button.waitForExistence(timeout: 1) && button.isEnabled && button.isHittable {
                button.tap()
                let disabled = XCTNSPredicateExpectation(predicate: NSPredicate { _, _ in
                    !button.exists || !button.isEnabled
                }, object: button)
                started = XCTWaiter.wait(for: [disabled], timeout: 3) == .completed
            }
            if button.exists && !button.isEnabled { started = true }
        } while !started && Date() < deadline
        XCTAssertTrue(started, app.debugDescription)
    }

    @MainActor
    private func playTwenty(in app: XCUIApplication, playReceiver: Bool = false) {
        startPlayback("Play twenty titles", in: app)
        let complete = app.staticTexts["Playback complete"].firstMatch
        XCTAssertTrue(complete.waitForExistence(timeout: 75), app.debugDescription)
        startPlayback("Play managed video", in: app)
        if playReceiver { startPlayback("Play HLS alternative", in: app) }
        let measured = app.staticTexts["Managed playback measured"].firstMatch
        XCTAssertTrue(measured.waitForExistence(timeout: 135), app.debugDescription)
    }
}
