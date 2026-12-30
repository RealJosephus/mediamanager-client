import Foundation

public enum TVMediaType {
    // URLSession can join repeated fields with a comma. A comma inside
    // quoted codec parameters still belongs to a single representation.
    public static func accepts(_ field: String?, book: Bool = false) -> Bool {
        guard let field else { return true }
        let token = #"[!#$%&'*+.^_\x60|~A-Za-z0-9-]+"#
        let value = #"(?:"(?:[^"\\]|\\.)*"|\#(token))"#
        let pattern = #"\A\#(token)/\#(token)[ \t]*(?:;[ \t]*(?:\#(token)[ \t]*=[ \t]*\#(value)[ \t]*)?)*\z"#
        guard field.range(of: pattern, options: .regularExpression) != nil else { return false }
        let mime = field.components(separatedBy: ";")[0].trimmingCharacters(in: .whitespaces).lowercased()
        if mime.hasPrefix("multipart/") || mime.hasSuffix("json") || mime.contains("mpegurl") || mime == "audio/x-scpls" {
            return false
        }
        if book {
            return !["text/html", "text/xml", "application/xml", "application/xhtml+xml", "application/problem+xml"].contains(mime)
        }
        return !mime.hasPrefix("text/") && !mime.hasSuffix("xml")
    }
}

// URLSession writes the response directly to a temporary file. Only a
// complete, anonymous HTTPS representation can enter the app's staging area.
final class MediaDownload: NSObject, URLSessionDownloadDelegate, @unchecked Sendable {
    private let pending: URL
    private let route: TVHTTPRoute
    private let progress: (Int64, Int64) -> Void
    private let complete: (Int64?) -> Void
    private var lastProgress: TimeInterval?
    private var size: Int64?

    init(pending: URL, route: TVHTTPRoute = .current, progress: @escaping (Int64, Int64) -> Void, complete: @escaping (Int64?) -> Void) {
        self.route = route
        self.pending = pending
        self.progress = progress
        self.complete = complete
    }

    private func allowed(_ url: URL?) -> Bool {
        guard let url else { return false }
        return url.scheme?.lowercased() == "https" && url.host?.isEmpty == false
            && url.user == nil && url.password == nil
    }

    func task(for url: URL) -> URLSessionDownloadTask? {
        guard allowed(url) else { return nil }
        var request = URLRequest(url: url)
        request.setValue("identity", forHTTPHeaderField: "Accept-Encoding")
        let config = URLSessionConfiguration.ephemeral
        config.urlCache = nil
        config.urlCredentialStorage = nil
        config.httpCookieStorage = nil
        config.httpShouldSetCookies = false
        route.configure(config, for: url)
        let session = URLSession(configuration: config, delegate: self, delegateQueue: nil)
        return session.downloadTask(with: request)
    }

    func urlSession(_ session: URLSession, task: URLSessionTask,
                    willPerformHTTPRedirection response: HTTPURLResponse, newRequest request: URLRequest,
                    completionHandler: @escaping (URLRequest?) -> Void) {
        completionHandler(allowed(request.url) ? request : nil)
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, didReceive challenge: URLAuthenticationChallenge,
                    completionHandler: @escaping (URLSession.AuthChallengeDisposition, URLCredential?) -> Void) {
        route.authenticate(challenge, completionHandler)
    }

    private func accepted(_ task: URLSessionTask) -> Bool {
        guard let response = task.response as? HTTPURLResponse, allowed(response.url), response.statusCode == 200,
              response.value(forHTTPHeaderField: "Content-Range") == nil,
              TVMediaType.accepts(response.value(forHTTPHeaderField: "Content-Type")) else { return false }
        if let field = response.value(forHTTPHeaderField: "Content-Length") {
            guard field.utf8.allSatisfy({ (48...57).contains($0) }), let length = Int64(field), length > 0,
                  response.expectedContentLength < 0 || response.expectedContentLength == length else { return false }
        }
        return (response.value(forHTTPHeaderField: "Content-Encoding")?.lowercased() ?? "identity") == "identity"
    }

    func urlSession(_ session: URLSession, downloadTask: URLSessionDownloadTask, didWriteData bytesWritten: Int64,
                    totalBytesWritten: Int64, totalBytesExpectedToWrite: Int64) {
        guard accepted(downloadTask) else { downloadTask.cancel(); return }
        let now = ProcessInfo.processInfo.systemUptime
        if let lastProgress, now - lastProgress < 0.2 { return }
        lastProgress = now
        progress(totalBytesWritten, totalBytesExpectedToWrite)
    }

    func urlSession(_ session: URLSession, downloadTask: URLSessionDownloadTask, didFinishDownloadingTo location: URL) {
        guard accepted(downloadTask), let response = downloadTask.response as? HTTPURLResponse else { return }
        let expected = response.value(forHTTPHeaderField: "Content-Length").flatMap { Int64($0) } ?? response.expectedContentLength
        do {
            let files = FileManager.default
            let attributes = try files.attributesOfItem(atPath: location.path)
            guard let count = (attributes[.size] as? NSNumber)?.int64Value, count > 0,
                  expected < 0 || count == expected else { return }
            try files.moveItem(at: location, to: pending)
            size = count
        } catch { return }
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
        session.finishTasksAndInvalidate()
        if error != nil, size != nil {
            try? FileManager.default.removeItem(at: pending)
            size = nil
        }
        complete(size)
    }
}
