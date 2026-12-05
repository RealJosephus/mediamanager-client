import UIKit
import XCTest

final class SafariTests: XCTestCase {
    @MainActor
    func testPlayTwentyTitles() throws {
        let family = UIDevice.current.userInterfaceIdiom == .pad ? "iPad" : "iPhone"
        let url = try XCTUnwrap(URL(string: "http://127.0.0.1:17853/scenario?device=\(family)"))
        XCUIDevice.shared.system.open(url)
        let safari = XCUIApplication(bundleIdentifier: "com.apple.mobilesafari")
        let button = safari.webViews.buttons["Play twenty titles"].firstMatch
        XCTAssertTrue(button.waitForExistence(timeout: 35), safari.debugDescription)
        XCTAssertTrue(button.isEnabled, safari.debugDescription)
        button.tap()
        let complete = safari.webViews.staticTexts["Playback complete"].firstMatch
        XCTAssertTrue(complete.waitForExistence(timeout: 75), safari.debugDescription)
    }
}
