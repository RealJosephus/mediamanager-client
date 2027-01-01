import CoreGraphics
import Foundation
import XCTest

private final class ManualRedirects: NSObject, URLSessionTaskDelegate, @unchecked Sendable {
    func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
                    newRequest request: URLRequest, completionHandler: @escaping (URLRequest?) -> Void) {
        completionHandler(nil)
    }
}

private final class DelayedRedirects: NSObject, URLSessionTaskDelegate, @unchecked Sendable {
    func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
                    newRequest request: URLRequest, completionHandler: @escaping (URLRequest?) -> Void) {
        // Hold the delegate while the child can already read the entire 302.
        Thread.sleep(forTimeInterval: 0.1)
        completionHandler(request)
    }
}

final class MediaDownloadTests: XCTestCase {
    func testOfflineRecoveryRetainsTheCommittedPrefixOnly() throws {
        let files = FileManager.default
        let cache = try XCTUnwrap(files.urls(for: .cachesDirectory, in: .userDomainMask).first)
        let slot = UUID().uuidString
        let id = String(repeating: "a1", count: 16)
        let folder = cache.appendingPathComponent("mediamanager-offline/s-\(slot)")
        try files.createDirectory(at: folder, withIntermediateDirectories: true)
        defer { try? files.removeItem(at: folder) }
        let file = folder.appendingPathComponent(id + ".media")
        XCTAssertEqual(try offlineFileSize(slot, id, 3), -1)
        XCTAssertFalse(files.fileExists(atPath: file.path))
        try Data("abcdef".utf8).write(to: file)
        XCTAssertEqual(try offlineFileSize(slot, id, 0), 6)
        XCTAssertThrowsError(try offlineFileSize("../" + slot, id, 3))
        XCTAssertThrowsError(try offlineFileSize(slot, id + "/../" + id, 3))
        XCTAssertEqual(try offlineFileSize(slot, id, 8), 6)
        XCTAssertEqual(try offlineFileSize(slot, id, 3), 3)
        XCTAssertEqual(try Data(contentsOf: file), Data("abc".utf8))
        let second = String(repeating: "bc", count: 16)
        try files.createSymbolicLink(at: folder.appendingPathComponent(second + ".media"), withDestinationURL: file)
        XCTAssertThrowsError(try offlineFileSize(slot, second, 1))
        XCTAssertEqual(try offlineFileSize(slot, id, 0), 3)
        try files.removeItem(at: file)
        XCTAssertEqual(try offlineFileSize(slot, id, 0), -1)
    }

    func testAuthenticatedProxyForFetchDownloadsReaderAndRealtime() throws {
        func port(_ name: String) throws -> String {
            let resource = try XCTUnwrap(Bundle(for: MediaDownloadTests.self).url(forResource: name, withExtension: "txt"))
            return try String(contentsOf: resource, encoding: .utf8)
        }
        let bridge = try port("tv-proxy-port")
        let host = try port("tv-cache-port")
        XCTAssertThrowsError(try TVHTTPRoute.bridge("http://fixture:token@example.invalid:8080", realm: "MediaManager"))
        XCTAssertThrowsError(try TVHTTPRoute.bridge("http://127.0.0.1:8080", realm: "MediaManager"))
        let route = try TVHTTPRoute.bridge("http://fixture:token@127.0.0.1:\(bridge)", realm: "MediaManager")
        let original = TVHTTPRoute.current
        let config = TVNetworkProtocol.configuration()
        config.urlCache = nil
        let session = URLSession(configuration: config)
        defer { session.invalidateAndCancel(); TVHTTPRoute.replace(original) }
        TVHTTPRoute.replace(route)

        let expected = Data(repeating: 97, count: 512 * 1024)
        let complete = try XCTUnwrap(URL(string: "https://tv-proxy.invalid/complete"))
        let pending = URL(fileURLWithPath: NSTemporaryDirectory()).appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: pending) }
        let downloaded = expectation(description: "anonymous media through CONNECT")
        let transfer = MediaDownload(pending: pending, progress: { _, _ in }, complete: { count in
            XCTAssertEqual(count, Int64(expected.count))
            XCTAssertEqual(try? Data(contentsOf: pending), expected)
            downloaded.fulfill()
        })
        try XCTUnwrap(transfer.task(for: complete)).resume()
        wait(for: [downloaded], timeout: 15)

        let source = try PDFRanges(XCTUnwrap(URL(string: "https://tv-proxy.invalid/stable.pdf")))
        defer { source.cancel() }
        XCTAssertEqual(try source.document().numberOfPages, 2)

        let hello = expectation(description: "shared library socket through CONNECT")
        let socket = TVSocket(try XCTUnwrap(URL(string: "wss://tv-proxy.invalid/events"))) { _, type, message, _ in
            if type == "message" {
                XCTAssertEqual(message, "ok")
                hello.fulfill()
            }
        }
        socket.start()
        wait(for: [hello], timeout: 15)
        socket.close()

        func fetch(_ url: URL, accepted: Bool, destination: URL? = nil, following: URLSession? = nil) {
            let done = expectation(description: url.host ?? "")
            let request = NSMutableURLRequest(url: url)
            if following != nil {
                URLProtocol.setProperty(true, forKey: "shouldFollowRedirects", in: request)
            }
            request.setValue("Basic untrusted", forHTTPHeaderField: "Proxy-Authorization")
            (following ?? session).dataTask(with: request as URLRequest) { data, response, error in
                if accepted {
                    XCTAssertNil(error, url.path)
                    XCTAssertEqual((response as? HTTPURLResponse)?.statusCode, 200, url.path)
                    XCTAssertEqual(response?.url, destination ?? url)
                    XCTAssertEqual(data, expected, url.path)
                } else {
                    XCTAssertNotNil(error)
                    XCTAssertNil(response)
                }
                done.fulfill()
            }.resume()
            wait(for: [done], timeout: 15)
        }
        let delivery = try XCTUnwrap(URL(string: "https://tv-proxy.invalid/delivery"))
        let manual = URLSession(configuration: config, delegate: ManualRedirects(), delegateQueue: nil)
        let delayed = URLSession(configuration: config, delegate: DelayedRedirects(), delegateQueue: nil)
        defer { manual.invalidateAndCancel(); delayed.invalidateAndCancel() }
        for _ in 0..<5 {
            let reviewed = expectation(description: "source plugin receives the original redirect for authorization")
            // Match ExpoURLSessionTask's non-wire request property.
            let request = NSMutableURLRequest(url: delivery)
            URLProtocol.setProperty(false, forKey: "shouldFollowRedirects", in: request)
            manual.dataTask(with: request as URLRequest) { data, response, error in
                XCTAssertNil(error)
                let redirect = response as? HTTPURLResponse
                XCTAssertEqual(redirect?.url, delivery)
                XCTAssertEqual(redirect?.statusCode, 302)
                XCTAssertEqual(redirect?.value(forHTTPHeaderField: "Location"), "/complete")
                XCTAssertEqual(data, Data("review".utf8))
                reviewed.fulfill()
            }.resume()
            wait(for: [reviewed], timeout: 15)
            fetch(delivery, accepted: true, destination: complete)
            fetch(delivery, accepted: true, destination: complete, following: delayed)
        }
        fetch(complete, accepted: true)
        fetch(try XCTUnwrap(URL(string: "https://tv-mismatch.invalid/complete")), accepted: false)
        TVHTTPRoute.replace(.direct)
        fetch(try XCTUnwrap(URL(string: "https://127.0.0.1:\(host)/complete")), accepted: true)
    }

    func testCoreGraphicsRequiresStableRangesEvenWithUnchangedLengthAndTimestamp() throws {
        let resource = try XCTUnwrap(Bundle(for: MediaDownloadTests.self).url(forResource: "tv-cache-port", withExtension: "txt"))
        let port = try String(contentsOf: resource, encoding: .utf8)
        for path in ["stable.pdf", "changed.pdf", "lost.pdf", "multipart.pdf", "login.pdf", "error.pdf",
                     "vendor.pdf", "mixed.pdf", "quoted.pdf", "tags.pdf", "dates.pdf", "unsigned.pdf", "range", "complete"] {
            let url = try XCTUnwrap(URL(string: "https://127.0.0.1:\(port)/\(path)"))
            let source = try PDFRanges(url)
            defer { source.cancel() }
            if path == "stable.pdf" || path == "quoted.pdf" {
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
        let invalid = ["Login.png", "joined", "unterminated", "multipart", "problem", "hls", "dash", "playlist"]
        for path in ["complete", "redirect", "denied", "empty", "range", "partial", "short", "downgrade", "slow", "complete?existing"] + invalid {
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
                if invalid.contains(path) { XCTAssertFalse(received, path) }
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
