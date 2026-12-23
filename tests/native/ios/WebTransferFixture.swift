import Foundation
import WebKit

/// The simulator runs the production delegate against a real WKDownload.
@MainActor
func exerciseBrowserTransfers(_ view: WKWebView) async throws {
    struct Failure: Error, CustomStringConvertible {
        let description: String
        init(_ text: String) { description = text }
    }

    let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    let profile = root.appendingPathComponent("profile")
    let server = URL(string: "http://127.0.0.1:17823/")!
    let body = Data((0..<131089).map { UInt8($0 % 251) })
    defer { try? FileManager.default.removeItem(at: root) }

    func waitFor(_ description: String, _ matches: () -> Bool) async throws {
        for _ in 0..<300 {
            if matches() { return }
            try await Task.sleep(nanoseconds: 50_000_000)
        }
        throw Failure(description)
    }

    var expired = 0
    let lost = WebDownloadStart({ _ in expired += 1 }, timeout: 1_000_000)
    try await waitFor("Start callback did not expire") { expired == 1 }
    lost.finish(nil)
    guard expired == 1 else { throw Failure("A late start completed twice") }

    func start(_ endpoint: String) async throws -> WebTransfer {
        let folder = profile.appendingPathComponent(UUID().uuidString)
        let request = URLRequest(url: URL(string: endpoint + "?ticket=private", relativeTo: server)!.absoluteURL)
        return try await withCheckedThrowingContinuation { result in
            WebDownloadStart.start(request, in: view) { operation in
                guard let operation else {
                    result.resume(throwing: Failure("Download did not start at " + endpoint))
                    return
                }
                let transfer = WebTransfer(operation, profile: "default", folder: folder) { address in
                    address.host == server.host && address.port == server.port && address.path != "/denied"
                }
                result.resume(returning: transfer)
            }
        }
    }

    let saved = try await start("auth")
    try await waitFor("Authenticated transfer did not finish") { saved.status != "downloading" }
    let file = profile.appendingPathComponent(saved.id).appendingPathComponent("signed.bin")
    let record = saved.snapshot()
    guard saved.status == "completed" else { throw Failure("Authenticated transfer \(saved.status)") }
    guard record["receivedBytes"] as? Int64 == Int64(body.count) else { throw Failure("Incorrect byte count") }
    guard record["url"] as? String == server.appendingPathComponent("ok").absoluteString else {
        throw Failure("The public address did not match the final resource")
    }
    guard try Data(contentsOf: file) == body else { throw Failure("Authenticated file contents changed") }

    for endpoint in ["redirect", "redirect", "short"] {
        let item = try await start(endpoint)
        try await waitFor("Failed response still active at \(endpoint)") { item.status != "downloading" }
        guard item.status == "failed" else { throw Failure("Published a rejected response at \(endpoint)") }
        try await waitFor("Rejected destination remained at \(endpoint)") {
            !FileManager.default.fileExists(atPath: profile.appendingPathComponent(item.id).path)
        }
    }

    let resumed = try await start("ok")
    try await waitFor("Transfer after rejection did not finish") { resumed.status != "downloading" }
    let next = profile.appendingPathComponent(resumed.id).appendingPathComponent("signed.bin")
    guard resumed.status == "completed", resumed.id != saved.id, try Data(contentsOf: next) == body else {
        throw Failure("Authenticated transfer failed after a rejected redirect")
    }

    let pending = try await start("pending")
    let destination = profile.appendingPathComponent(pending.id)
    try await waitFor("No destination for held response") {
        pending.status == "downloading" && FileManager.default.fileExists(atPath: destination.path)
    }
    pending.cancel()
    pending.cancel()
    let (_, reply) = try await URLSession.shared.data(from: server.appendingPathComponent("release"))
    try await waitFor("Cancelled destination remained") { !FileManager.default.fileExists(atPath: destination.path) }
    guard (reply as? HTTPURLResponse)?.statusCode == 204, pending.status == "failed",
          try Data(contentsOf: file) == body else { throw Failure("Retirement changed another transfer") }

    let alias = root.appendingPathComponent("alias")
    try FileManager.default.createSymbolicLink(at: alias, withDestinationURL: profile)
    guard !WebTransfer.owns(alias.appendingPathComponent(saved.id)) else {
        throw Failure("A symbolic link replaced the profile directory")
    }
}
