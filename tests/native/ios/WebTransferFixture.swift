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

    func start(_ endpoint: String, origin: URL? = nil, browser: WKWebView? = nil) async throws -> WebTransfer {
        let folder = profile.appendingPathComponent(UUID().uuidString)
        let source = origin ?? server
        let request = URLRequest(url: URL(string: endpoint + "?ticket=private", relativeTo: source)!.absoluteURL)
        return try await withCheckedThrowingContinuation { result in
            WebDownloadStart.start(request, in: browser ?? view) { operation in
                guard let operation else {
                    result.resume(throwing: Failure("Download did not start at " + endpoint))
                    return
                }
                let transfer = WebTransfer(operation, profile: "default", folder: folder) { address in
                    address.host == source.host && address.port == source.port && address.path != "/denied"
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

    if #available(iOS 17.0, *) {
        let config = WKWebViewConfiguration()
        let store = WKWebsiteDataStore.nonPersistent()
        config.websiteDataStore = store
        guard mm_web_proxy_supported(), !MMSetWebStoreProxy(store, "http://fixture:token@example.invalid:80"),
              MMSetWebStoreProxy(store, nil) else { throw Failure("Invalid proxy registration") }
        let browser = WKWebView(frame: view.bounds, configuration: config)
        view.superview?.insertSubview(browser, belowSubview: view)
        defer {
            browser.removeFromSuperview()
            _ = MMSetWebStoreProxy(nil, nil)
        }
        let target = URL(string: "http://web-proxy.invalid:17825/")!
        // Apply to a retained view, without replacing its cookie partition.
        guard MMSetWebStoreProxy(nil, "http://fixture:token@127.0.0.1:17824") else {
            throw Failure("Could not activate the test proxy")
        }
        browser.load(URLRequest(url: target))
        try await waitFor("WebKit failed to proxy the document or script") {
            !browser.isLoading && browser.title == "Proxied"
        }
        let download = try await start("download", origin: target, browser: browser)
        try await waitFor("WKDownload did not use the browsing proxy") { download.status != "downloading" }
        let protectedFile = profile.appendingPathComponent(download.id).appendingPathComponent("proxied.bin")
        guard download.status == "completed", try Data(contentsOf: protectedFile) == Data("authenticated WKDownload".utf8),
              download.snapshot()["url"] as? String == target.appendingPathComponent("attachment").absoluteString else {
            throw Failure("Proxied cookies, redirects or transfer contents changed")
        }
    }

    let alias = root.appendingPathComponent("alias")
    try FileManager.default.createSymbolicLink(at: alias, withDestinationURL: profile)
    guard !WebTransfer.owns(alias.appendingPathComponent(saved.id)) else {
        throw Failure("A symbolic link replaced the profile directory")
    }
}
