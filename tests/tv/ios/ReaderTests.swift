import XCTest

extension FocusTests {
    @MainActor
    func exerciseBooks() throws {
        continueAfterFailure = false
        let remote = XCUIRemote.shared
        openLibrary()
        selectButton("Books")
        let titles = ["EPUB chapters", "ZIP comic", "RAR comic", "Solid 7z comic", "Tar comic", "PDF pages"]
        for (index, title) in titles.enumerated() {
            if index > 0 { remote.press(.down) }
            XCTAssertTrue(focused(title).waitForExistence(timeout: 10), app.debugDescription)
            remote.press(.select)
            func verify(second: Bool) throws {
                if title == "EPUB chapters" {
                    let heading = second ? "The second chapter" : "The first chapter"
                    let page = app.buttons.matching(NSPredicate(format: "hasFocus == YES AND label CONTAINS %@", heading)).firstMatch
                    XCTAssertTrue(page.waitForExistence(timeout: 15), app.debugDescription)
                } else {
                    let number = second ? 2 : 1
                    XCTAssertTrue(app.staticTexts["Page \(number) of 2"].waitForExistence(timeout: 15), app.debugDescription)
                    let rgb = title == "PDF pages" ? (second ? [255, 0, 0] : [0, 255, 0]) : (second ? [240, 16, 16] : [16, 240, 16])
                    _ = try pixel(rgb, name: "\(title) \(number)")
                }
                XCTAssertFalse(app.webViews.firstMatch.exists)
            }
            try verify(second: false)
            remote.press(.right)
            try verify(second: true)
            var excerpt: String?
            if title == "EPUB chapters" {
                remote.press(.left)
                try verify(second: false)
                remote.press(.right)
                try verify(second: true)
                remote.press(.right)
                let page = app.buttons.matching(NSPredicate(format: "hasFocus == YES AND label CONTAINS 'Passage ' AND NOT (label CONTAINS 'The second chapter')")).firstMatch
                XCTAssertTrue(page.waitForExistence(timeout: 10), app.debugDescription)
                excerpt = page.label
            }
            if title == "ZIP comic" {
                remote.press(.left)
                try verify(second: false)
                remote.press(.right)
                try verify(second: true)
            }
            if title == "PDF pages" {
                for (paper, expected) in [("White", [236, 27, 26]), ("Sepia", [10, 245, 247]), ("Dark", [255, 0, 0])] {
                    selectButton("Paper · " + paper)
                    _ = try pixel(expected, name: "Repaint PDF from " + paper)
                    XCTAssertTrue(app.staticTexts["Page 2 of 2"].waitForExistence(timeout: 5))
                }
                selectButton("Mark as read")
            }
            remote.press(.menu)
            XCTAssertTrue(focused(title).waitForExistence(timeout: 8), app.debugDescription)
            remote.press(.select)
            if let excerpt {
                XCTAssertTrue(focused(excerpt).waitForExistence(timeout: 15), app.debugDescription)
            } else {
                try verify(second: true)
            }
            remote.press(.menu)
            XCTAssertTrue(focused(title).waitForExistence(timeout: 8), app.debugDescription)
        }
        remote.press(.down)
        XCTAssertTrue(focused("Locked PDF").waitForExistence(timeout: 8))
        for number in 1...2 {
            remote.press(.select)
            XCTAssertTrue(app.keyboards.firstMatch.waitForExistence(timeout: 15), app.debugDescription)
            app.typeText("reader-fixture")
            remote.press(.menu)
            let keyboardClosed = XCTNSPredicateExpectation(predicate: NSPredicate(format: "exists == false"),
                                                          object: app.keyboards.firstMatch)
            XCTAssertEqual(XCTWaiter.wait(for: [keyboardClosed], timeout: 8), .completed, app.debugDescription)
            selectButton("Open PDF")
            let status = app.staticTexts["Page \(number) of 2"]
            XCTAssertTrue(status.waitForExistence(timeout: 10), app.debugDescription)
            if number == 1 {
                selectButton("Next page")
                XCTAssertTrue(app.staticTexts["Page 2 of 2"].waitForExistence(timeout: 10))
            }
            remote.press(.menu)
            XCTAssertTrue(focused("Locked PDF").waitForExistence(timeout: 8))
        }
    }
}
