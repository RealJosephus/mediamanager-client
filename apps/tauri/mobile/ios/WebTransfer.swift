import Darwin
import Foundation
import WebKit

/// WebKit can drop a start callback when its network process exits. Bound
/// only the handoff to WKDownload, leaving the transfer itself unrestricted.
@MainActor final class WebDownloadStart {
    private var completion: ((WKDownload?) -> Void)?
    private var deadline: Task<Void, Never>?

    init(_ completion: @escaping (WKDownload?) -> Void, timeout: UInt64 = 15_000_000_000) {
        self.completion = completion
        deadline = Task { [self] in
            do { try await Task.sleep(nanoseconds: timeout) } catch { return }
            finish(nil)
        }
    }

    func finish(_ download: WKDownload?) {
        guard let completion else {
            download?.cancel(nil)
            return
        }
        self.completion = nil
        deadline?.cancel()
        deadline = nil
        completion(download)
    }

    static func start(_ request: URLRequest, in view: WKWebView, completion: @escaping (WKDownload?) -> Void) {
        let handoff = WebDownloadStart(completion)
        view.startDownload(using: request) { handoff.finish($0) }
    }
}

/// One WKDownload delegate per accepted transfer. Keep only the public snapshot
/// after completion so a signed original request cannot outlive its operation.
@MainActor final class WebTransfer: NSObject, WKDownloadDelegate {
    private var download: WKDownload?
    let profile: String
    let id: String
    private let folder: URL
    private let allows: (URL) -> Bool
    private var name = "download"
    private var url = ""
    private var mime = ""
    private var pending: URL?
    private var expected: Int64?
    private var received: Int64 = 0
    private var total: Int64 = 0
    private(set) var status = "downloading"

    init(_ download: WKDownload, profile: String, folder: URL, allows: @escaping (URL) -> Bool) {
        self.download = download
        self.profile = profile
        self.folder = folder
        self.id = folder.lastPathComponent
        self.allows = allows
        super.init()
        download.delegate = self
    }

    nonisolated static func readable(_ name: String) -> Bool {
        ["epub","pdf","cbz","cbr","cb7","cbt"].contains((name as NSString).pathExtension.lowercased())
    }

    nonisolated static func playable(_ name: String) -> Bool {
        let ext = (name as NSString).pathExtension.lowercased()
        return ["mp4","mkv","mov","m4v","webm","avi","ts","m2ts","mpeg","mpg","flv","mp3","aac","flac","m4a","ogg","oga","opus","wav","aiff","alac","wma"].contains(ext)
    }

    func snapshot() -> [String: Any] {
        let progress = download?.progress
        var data: [String: Any] = ["id": id, "profileId": profile, "fileName": name, "url": url, "mimeType": mime,
            "status": status, "receivedBytes": max(0, progress?.completedUnitCount ?? received),
            "readableInClient": status == "completed" && Self.readable(name),
            "playableInClient": status == "completed" && Self.playable(name)]
        let size = progress?.totalUnitCount ?? total
        if size > 0 { data["totalBytes"] = size }
        return data
    }

    // Only the Downloads, profile and transfer directories below Documents
    // are under our control. Never follow a replacement link in any of them.
    nonisolated static func owns(_ folder: URL, create: Bool = false) -> Bool {
        let profile = folder.deletingLastPathComponent()
        for dir in [profile.deletingLastPathComponent(), profile, folder] {
            var info = stat()
            if dir.path.withCString({ lstat($0, &info) }) != 0 {
                guard create, errno == ENOENT, dir.path.withCString({ mkdir($0, 0o700) }) == 0 else { return false }
            } else if (info.st_mode & S_IFMT) != S_IFDIR || (create && dir == folder) {
                return false
            }
        }
        return true
    }

    nonisolated private static func discard(_ temp: URL?) {
        guard let temp, temp.lastPathComponent == "incoming.part" else { return }
        let folder = temp.deletingLastPathComponent()
        guard owns(folder) else { return }
        // Both calls are non-recursive and leave any other files intact.
        _ = temp.path.withCString { unlink($0) }
        _ = folder.path.withCString { rmdir($0) }
    }

    private func settle(bytes: Int64? = nil) {
        guard let download else { return }
        received = bytes ?? download.progress.completedUnitCount
        total = download.progress.totalUnitCount
        status = bytes == nil ? "failed" : "completed"
        self.download = nil
        download.delegate = nil
        if bytes == nil { Self.discard(pending) }
        pending = nil
    }

    func cancel() {
        guard let download else { return }
        let path = pending
        settle()
        // The network process may still hold or create the partial file.
        download.cancel { _ in Self.discard(path) }
    }

    func download(_ task: WKDownload, willPerformHTTPRedirection response: HTTPURLResponse, newRequest request: URLRequest,
                  decisionHandler: @escaping @MainActor @Sendable (WKDownload.RedirectPolicy) -> Void) {
        guard task === download, let next = request.url, allows(next),
              response.url?.scheme?.lowercased() != "https" || next.scheme?.lowercased() == "https" else {
            guard task === download else { decisionHandler(.cancel); return }
            // Cancel the pending network task while the redirect is still
            // suspended. Otherwise a 302 body can request a destination
            // after WebKit has already retired the download proxy.
            settle()
            task.cancel { _ in decisionHandler(.cancel) }
            return
        }
        decisionHandler(.allow)
    }

    func download(_ task: WKDownload, decideDestinationUsing response: URLResponse, suggestedFilename: String,
                  completionHandler: @escaping (URL?) -> Void) {
        let http = response as? HTTPURLResponse
        guard task === download, pending == nil, let address = response.url, allows(address),
              http == nil || http?.statusCode == 200, Self.owns(folder, create: true) else {
            if task === download { settle() }
            completionHandler(nil)
            return
        }
        let encoding = http?.value(forHTTPHeaderField: "Content-Encoding")?.lowercased()
        if response.expectedContentLength >= 0 && (encoding == nil || encoding == "identity") {
            expected = response.expectedContentLength
        }
        var original = URLComponents(url: address, resolvingAgainstBaseURL: false)
        original?.query = nil
        original?.fragment = nil
        url = original?.string ?? ""
        mime = response.mimeType ?? ""
        let candidate = (suggestedFilename as NSString).lastPathComponent.trimmingCharacters(in: .init(charactersIn: ". "))
        if !candidate.isEmpty && candidate.lowercased() != "incoming.part" && candidate.utf8.count <= 240
            && candidate.rangeOfCharacter(from: .controlCharacters) == nil {
            name = candidate
        }
        pending = folder.appendingPathComponent("incoming.part")
        completionHandler(pending)
    }

    func downloadDidFinish(_ task: WKDownload) {
        guard task === download else { return }
        var info = stat()
        guard let temp = pending, Self.owns(folder), temp.path.withCString({ lstat($0, &info) }) == 0,
              (info.st_mode & S_IFMT) == S_IFREG, expected == nil || expected == info.st_size else {
            settle()
            return
        }
        do {
            try FileManager.default.moveItem(at: temp, to: folder.appendingPathComponent(name))
            settle(bytes: info.st_size)
        } catch { settle() }
    }

    func download(_ task: WKDownload, didFailWithError error: Error, resumeData: Data?) {
        if task === download { settle() }
    }
}
