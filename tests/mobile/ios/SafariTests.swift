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
        if !safari.buttons["Play twenty titles"].waitForExistence(timeout: 12) {
            // A newly provisioned iPad may show its editable Start Page over the externally opened tab.
            let address = safari.textFields["Address"].firstMatch
            XCTAssertTrue(address.waitForExistence(timeout: 10), safari.debugDescription)
            address.tap()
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
        let moreActions = activities.cells.matching(identifier: "actionGroupCell")
            .containing(NSPredicate(format: "label == 'More'")).firstMatch
        if !addToHome.waitForExistence(timeout: 2), moreActions.waitForExistence(timeout: 5), moreActions.isHittable {
            moreActions.tap()
        }
        for _ in 0..<4 {
            if addToHome.exists && addToHome.isHittable { break }
            if activities.exists && activities.isHittable { activities.swipeUp() } else { safari.swipeUp() }
        }
        XCTAssertTrue(addToHome.exists && addToHome.isHittable, safari.debugDescription)
        addToHome.tap()
        let name = safari.textFields.matching(NSPredicate(format: "value == 'MM Playback'")).firstMatch
        let webApp = safari.switches["Open as Web App"].firstMatch
        XCTAssertTrue(name.waitForExistence(timeout: 10) || webApp.exists, safari.debugDescription)
        dismissKeyboardTutorial(in: safari)
        if webApp.exists && webApp.isHittable && webApp.value as? String == "0" { webApp.tap() }
        let add = safari.buttons["Add"].firstMatch
        XCTAssertTrue(add.waitForExistence(timeout: 10) && add.isHittable && add.isEnabled, safari.debugDescription)
        for _ in 0..<3 {
            add.tap()
            let dismissed = XCTNSPredicateExpectation(predicate: NSPredicate(format: "exists == false"), object: add)
            if XCTWaiter.wait(for: [dismissed], timeout: 4) == .completed { break }
            dismissKeyboardTutorial(in: safari)
        }
        XCTAssertFalse(add.exists && add.isHittable, safari.debugDescription)
        let home = XCUIApplication(bundleIdentifier: "com.apple.springboard")
        let icon = home.icons["MM Playback"].firstMatch
        if !icon.waitForExistence(timeout: 3) { XCUIDevice.shared.press(.home) }
        for _ in 0..<4 {
            if icon.exists && icon.isHittable { break }
            home.swipeLeft()
        }
        XCTAssertTrue(icon.exists && icon.isHittable, home.debugDescription)
        icon.tap()
        playTwenty(in: XCUIApplication(bundleIdentifier: "com.apple.webapp"))
    }

    @MainActor
    private func dismissKeyboardTutorial(in app: XCUIApplication) {
        let home = XCUIApplication(bundleIdentifier: "com.apple.springboard")
        for owner in [app, home] {
            let next = owner.buttons["Continue"].firstMatch
            if next.exists && next.isHittable { next.tap(); return }
        }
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
            let managed = app.buttons["Play managed video"].firstMatch
            let measured = app.staticTexts["Managed playback measured"].firstMatch
            if managed.waitForExistence(timeout: 35) { managed.tap() }
            XCTAssertTrue(measured.waitForExistence(timeout: 65), app.debugDescription)
        }
    }
}
