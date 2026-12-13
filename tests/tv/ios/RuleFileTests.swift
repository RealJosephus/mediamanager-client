import XCTest

extension FocusTests {
    @MainActor
    private func openFileTransfer(_ button: String) throws -> [String: String] {
        selectButton(button)
        let instructions = app.staticTexts.matching(NSPredicate(format: "label CONTAINS 'Pairing code:'")).firstMatch
        XCTAssertTrue(instructions.waitForExistence(timeout: 12), app.debugDescription)
        let words = instructions.label.components(separatedBy: .whitespacesAndNewlines)
        let address = try XCTUnwrap(words.first { $0.hasPrefix("http://") })
        let code = try XCTUnwrap(words.first { $0.range(of: #"^[0-9]{8}$"#, options: .regularExpression) != nil })
        return ["address": address, "code": code]
    }

    // The host browser reads only the address and code visible on screen. The
    // mailbox belongs to the XCTest runner, outside the released app's sandbox.
    @MainActor
    private func browser(_ action: String, _ pairing: [String: String]) throws {
        let directory = FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask)[0]
            .appendingPathComponent("rule-file-browser")
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        let request = directory.appendingPathComponent(action + ".json")
        let receipt = directory.appendingPathComponent(action + ".result")
        try JSONEncoder().encode(pairing).write(to: request, options: .atomic)
        let deadline = Date().addingTimeInterval(45)
        while !FileManager.default.fileExists(atPath: receipt.path), Date() < deadline {
            RunLoop.current.run(until: Date().addingTimeInterval(0.1))
        }
        XCTAssertEqual(try String(contentsOf: receipt, encoding: .utf8), "ok", action)
    }

    @MainActor
    func exerciseRuleFiles() throws {
        let importButton = "Import filter settings"
        let cancelled = try openFileTransfer(importButton)
        selectButton("Cancel transfer")
        try browser("cancelled", cancelled)
        let dismissed = try openFileTransfer(importButton)
        XCUIRemote.shared.press(.menu)
        try browser("menu", dismissed)
        XCTAssertTrue(app.buttons[importButton].waitForExistence(timeout: 5))

        try browser("lockout", openFileTransfer("Export filter settings"))
        XCTAssertTrue(app.staticTexts["Too many incorrect pairing codes. Start a new transfer."].waitForExistence(timeout: 10))
        try browser("invalid", openFileTransfer(importButton))
        XCTAssertTrue(app.descendants(matching: .any)["Enter a valid filter or filter settings file."].waitForExistence(timeout: 10))
        XCTAssertTrue(app.staticTexts["17 comments"].exists)

        try browser("external", openFileTransfer(importButton))
        XCTAssertTrue(app.buttons["Import these rules"].waitForExistence(timeout: 10), app.debugDescription)
        XCTAssertTrue(app.staticTexts["17 comments"].exists)
        selectButton("Import these rules")
        XCTAssertTrue(app.staticTexts["10 comments"].waitForExistence(timeout: 10), app.debugDescription)
        try browser("download", openFileTransfer("Export filter settings"))
        XCTAssertTrue(app.staticTexts["Rules exported."].waitForExistence(timeout: 10))
        selectButton("Remove filter")
        XCTAssertTrue(app.staticTexts["17 comments"].waitForExistence(timeout: 10))
        try browser("reimport", openFileTransfer(importButton))
        selectButton("Import these rules")
        XCTAssertTrue(app.staticTexts["10 comments"].waitForExistence(timeout: 10))
        selectButton("Remove filter")
        XCTAssertTrue(app.staticTexts["17 comments"].waitForExistence(timeout: 10))

        _ = try openFileTransfer(importButton)
        selectButton("Restore last TV export")
        selectButton("Import these rules")
        XCTAssertTrue(app.staticTexts["16 comments"].waitForExistence(timeout: 10))
        selectButton("Remove filter")
        XCTAssertTrue(app.staticTexts["17 comments"].waitForExistence(timeout: 10))

        let backgrounded = try openFileTransfer(importButton)
        XCUIRemote.shared.press(.home)
        XCTAssertTrue(app.wait(for: .runningBackground, timeout: 5) || app.wait(for: .runningBackgroundSuspended, timeout: 5))
        try browser("background", backgrounded)
        app.activate()
        XCTAssertTrue(app.buttons[importButton].waitForExistence(timeout: 10))
        XCTAssertFalse(app.buttons["Cancel transfer"].exists)
    }
}
