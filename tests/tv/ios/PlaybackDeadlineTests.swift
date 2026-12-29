import Foundation
import XCTest

final class PlaybackDeadlineTests: XCTestCase {
    @MainActor
    func testReturningToMetalAfterSleepRevokesBeforeQueuedTimer() throws {
        let gate = PlaybackDeadline()
        var count = 0
        let expiry = UInt64(Date().timeIntervalSince1970 * 1000) + 300
        try gate.replace(String(expiry)) { count += 1 }
        XCTAssertTrue(gate.check())
        // Hold the view queue across the cutoff. The foreground callback
        // must reject the source even if the timer is still waiting.
        Thread.sleep(forTimeInterval: 0.4)
        XCTAssertFalse(gate.check())
        XCTAssertFalse(gate.check())
        XCTAssertEqual(count, 1)
        try gate.replace(nil) { XCTFail("Local files have no network deadline") }
        RunLoop.current.run(until: Date().addingTimeInterval(0.2))
        XCTAssertTrue(gate.check())
        XCTAssertEqual(count, 1)
    }

    @MainActor
    func testPausedPlayerExpiresOnceWithoutPollingAndRejectsOldCallbacks() throws {
        let gate = PlaybackDeadline()
        let expiry = UInt64(Date().timeIntervalSince1970 * 1000) + 800
        try gate.replace(String(expiry)) { XCTFail("Expired a replaced input") }
        let released = expectation(description: "View timer releases the paused stream")
        released.assertForOverFulfill = true
        try gate.replace(String(expiry)) { released.fulfill() }
        for invalid in ["", "0", "1", "-1", "123.4", "+\(expiry)", "0\(expiry)", "9007199254740992"] {
            XCTAssertThrowsError(try gate.replace(invalid) { XCTFail("Invalid network deadline") })
            XCTAssertEqual(gate.value, expiry)
        }
        wait(for: [released], timeout: 5)
        XCTAssertFalse(gate.check())
        XCTAssertNil(gate.value)
        let abandoned = UInt64(Date().timeIntervalSince1970 * 1000) + 300
        try gate.replace(String(abandoned)) { XCTFail("Expired a stopped input") }
        gate.clear()
        RunLoop.current.run(until: Date().addingTimeInterval(0.5))
        XCTAssertTrue(gate.check())
    }
}
