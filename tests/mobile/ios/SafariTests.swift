import UIKit
import XCTest

final class SafariTests: XCTestCase {
    @MainActor
    func testPlayTwentyTitles() throws {
        continueAfterFailure = false
        let family = UIDevice.current.userInterfaceIdiom == .pad ? "iPad" : "iPhone"
        let url = try XCTUnwrap(URL(string: "https://127.0.0.1:17853/scenario?device=\(family)"))
        XCUIDevice.shared.system.open(url)
        let safari = XCUIApplication(bundleIdentifier: "com.apple.mobilesafari")
        playTwenty(in: safari)

        let share = safari.buttons.matching(NSPredicate(format: "label BEGINSWITH[c] 'Share'")).firstMatch
        if !share.exists || !share.isHittable { safari.buttons["More"].tap() }
        XCTAssertTrue(share.waitForExistence(timeout: 10), safari.debugDescription)
        share.tap()
        let addToHome = safari.descendants(matching: .any).matching(NSPredicate(format: "label == 'Add to Home Screen'")).firstMatch
        for _ in 0..<4 {
            if addToHome.exists && addToHome.isHittable { break }
            safari.swipeUp()
        }
        XCTAssertTrue(addToHome.exists && addToHome.isHittable, safari.debugDescription)
        addToHome.tap()
        let webApp = safari.switches["Open as Web App"]
        if webApp.exists && webApp.value as? String == "0" { webApp.tap() }
        let add = safari.buttons["Add"].firstMatch
        XCTAssertTrue(add.waitForExistence(timeout: 10), safari.debugDescription)
        add.tap()
        let home = XCUIApplication(bundleIdentifier: "com.apple.springboard")
        if home.state != .runningForeground { XCUIDevice.shared.press(.home) }
        let icon = home.icons["MM Playback"].firstMatch
        for _ in 0..<4 {
            if icon.exists && icon.isHittable { break }
            home.swipeLeft()
        }
        XCTAssertTrue(icon.exists && icon.isHittable, home.debugDescription)
        icon.tap()
        playTwenty(in: XCUIApplication(bundleIdentifier: "com.apple.webapp"))
    }

    @MainActor
    private func playTwenty(in app: XCUIApplication) {
        let button = app.buttons["Play twenty titles"].firstMatch
        let closeTip = app.buttons.matching(NSPredicate(format: "identifier == 'xmark.circle.fill' AND label == 'Close'")).firstMatch
        let deadline = Date().addingTimeInterval(60)
        var started = false
        repeat {
            if closeTip.exists && closeTip.isHittable { closeTip.tap() }
            if button.waitForExistence(timeout: 1) && button.isEnabled && button.isHittable {
                button.tap()
                let disabled = XCTNSPredicateExpectation(predicate: NSPredicate(format: "enabled == false"), object: button)
                started = XCTWaiter.wait(for: [disabled], timeout: 3) == .completed
            }
            if button.exists && !button.isEnabled { started = true }
        } while !started && Date() < deadline
        XCTAssertTrue(started, app.debugDescription)
        if started {
            let complete = app.staticTexts["Playback complete"].firstMatch
            XCTAssertTrue(complete.waitForExistence(timeout: 75), app.debugDescription)
        }
    }
}
