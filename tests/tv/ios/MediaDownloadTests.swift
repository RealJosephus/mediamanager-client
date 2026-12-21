import CoreGraphics
import Foundation
import XCTest

final class MediaDownloadTests: XCTestCase {
    func testCoreGraphicsRequiresStableRangesEvenWithUnchangedLengthAndTimestamp() throws {
        let resource = try XCTUnwrap(Bundle(for: MediaDownloadTests.self).url(forResource: "tv-cache-port", withExtension: "txt"))
        let port = try String(contentsOf: resource, encoding: .utf8)
        for path in ["stable.pdf", "changed.pdf", "lost.pdf", "multipart.pdf", "range", "complete"] {
            let url = try XCTUnwrap(URL(string: "https://127.0.0.1:\(port)/\(path)"))
            let source = try PDFRanges(url)
            defer { source.cancel() }
            if path == "stable.pdf" {
                let document = try source.document()
                XCTAssertEqual(document.numberOfPages, 2)
                XCTAssertFalse(source.failed)
            } else {
                XCTAssertThrowsError(try source.document(), path)
                XCTAssertEqual(source.unsupported, path == "complete", path)
            }
        }
    }

    func testAnonymousFullResponseAndCancellation() throws {
        let resource = try XCTUnwrap(Bundle(for: MediaDownloadTests.self).url(forResource: "tv-cache-port", withExtension: "txt"))
        let port = try String(contentsOf: resource, encoding: .utf8)
        let root = URL(fileURLWithPath: NSTemporaryDirectory()).appendingPathComponent(UUID().uuidString)
        let files = FileManager.default
        try files.createDirectory(at: root, withIntermediateDirectories: false)
        defer { try? files.removeItem(at: root) }
        let expected = Data(repeating: 97, count: 512 * 1024)
        for path in ["complete", "redirect", "denied", "empty", "range", "partial", "short", "downgrade", "slow", "complete?existing"] {
            let url = try XCTUnwrap(URL(string: "https://127.0.0.1:\(port)/\(path)"))
            let pending = root.appendingPathComponent(UUID().uuidString)
            let exists = path.contains("existing")
            if exists { try Data([1]).write(to: pending) }
            let done = expectation(description: path)
            var received = false
            var task: URLSessionDownloadTask?
            let transfer = MediaDownload(pending: pending, progress: { bytes, total in
                XCTAssertGreaterThan(bytes, 0)
                if total >= 0 { XCTAssertLessThanOrEqual(bytes, total) }
                received = true
                if path == "slow" { task?.cancel() }
            }, complete: { count in
                if path == "complete" || path == "redirect" {
                    XCTAssertEqual(count, Int64(expected.count), path)
                    XCTAssertEqual(try? Data(contentsOf: pending), expected, path)
                } else {
                    XCTAssertNil(count, path)
                    if exists { XCTAssertEqual(try? Data(contentsOf: pending), Data([1])) }
                    else { XCTAssertFalse(files.fileExists(atPath: pending.path), path) }
                }
                if path == "slow" { XCTAssertTrue(received) }
                task = nil
                done.fulfill()
            })
            XCTAssertNil(transfer.task(for: try XCTUnwrap(URL(string: "http://127.0.0.1/unsafe"))))
            task = try XCTUnwrap(transfer.task(for: url))
            task?.resume()
            wait(for: [done], timeout: 15)
        }
    }
}
