import CoreGraphics
import Foundation
#if canImport(TVPlayback)
import TVPlayback
#endif

// Core Graphics calls its provider synchronously. All document operations run on
// the reader queue; URLSession delivers responses on a separate serial queue.
final class PDFRanges: NSObject, URLSessionDataDelegate, @unchecked Sendable {
    private let url: URL
    private let route: TVHTTPRoute
    private let io = NSLock()
    private let lifetime = NSLock()
    private var closed = false
    private let blockSize = 256 * 1024
    private var cache: [(Int, Data)] = []
    private var size = 0
    private(set) var unsupported = false
    private(set) var failed = false
    private var entityTag: String?
    private var modified: String?
    private var requested = 0...0
    private var bytes = Data()
    private var valid = false
    private let completed = DispatchSemaphore(value: 0)
    private var session: URLSession!
    private let httpDate: DateFormatter = {
        let format = DateFormatter()
        format.locale = Locale(identifier: "en_US_POSIX")
        format.timeZone = TimeZone(secondsFromGMT: 0)
        format.dateFormat = "EEE, dd MMM yyyy HH:mm:ss 'GMT'"
        format.isLenient = false
        return format
    }()

    private func validVersion(_ tag: String?, _ modified: String?) -> Bool {
        if let tag {
            let opaque = tag.hasPrefix("W/") ? tag.dropFirst(2) : tag[...]
            guard opaque.count >= 2, opaque.first == "\"", opaque.last == "\"",
                  opaque.dropFirst().dropLast().unicodeScalars.allSatisfy({
                      $0.value == 33 || (35...126).contains($0.value) || (128...255).contains($0.value)
                  }) else { return false }
        }
        if let modified {
            guard let date = httpDate.date(from: modified), httpDate.string(from: date) == modified else { return false }
        }
        return true
    }

    private func validContentType(_ field: String?) -> Bool {
        guard let field else { return true }
        // Quoted values can contain commas. A comma between two types
        // means the origin did not identify one representation.
        let token = #"[!#$%&'*+.^_\x60|~A-Za-z0-9-]+"#
        let value = #"(?:"(?:[^"\\]|\\.)*"|\#(token))"#
        let pattern = #"\A\#(token)/\#(token)[ \t]*(?:;[ \t]*(?:\#(token)[ \t]*=[ \t]*\#(value)[ \t]*)?)*\z"#
        guard field.range(of: pattern, options: .regularExpression) != nil else { return false }
        let mime = field.components(separatedBy: ";")[0].trimmingCharacters(in: .whitespaces).lowercased()
        return !mime.hasPrefix("multipart/") && !mime.hasSuffix("+json") &&
            !["text/html", "text/xml", "text/json", "application/json", "application/xml",
              "application/xhtml+xml", "application/problem+xml"].contains(mime)
    }

    init(_ url: URL, route: TVHTTPRoute = .current) throws {
        guard ["http", "https"].contains(url.scheme?.lowercased() ?? ""), url.host != nil,
              url.user == nil, url.password == nil else { throw BookError.invalid }
        self.url = url
        self.route = route
        super.init()
        let config = URLSessionConfiguration.ephemeral
        config.httpShouldSetCookies = false
        config.urlCredentialStorage = nil
        config.urlCache = nil
        route.configure(config, for: url)
        config.timeoutIntervalForRequest = 20
        config.timeoutIntervalForResource = 60
        let callbacks = OperationQueue()
        callbacks.maxConcurrentOperationCount = 1
        session = URLSession(configuration: config, delegate: self, delegateQueue: callbacks)
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, didReceive challenge: URLAuthenticationChallenge,
                    completionHandler: @escaping (URLSession.AuthChallengeDisposition, URLCredential?) -> Void) {
        route.authenticate(challenge, completionHandler)
    }

    func cancel() {
        lifetime.lock(); defer { lifetime.unlock() }
        if !closed { closed = true; session.invalidateAndCancel() }
    }

    private func read(_ range: ClosedRange<Int>) -> Data? {
        requested = range
        valid = false
        bytes = Data()
        var request = URLRequest(url: url)
        request.setValue("bytes=\(range.lowerBound)-\(range.upperBound)", forHTTPHeaderField: "Range")
        request.setValue("identity", forHTTPHeaderField: "Accept-Encoding")
        let validator = entityTag?.hasPrefix("W/") == false ? entityTag : modified
        if let validator { request.setValue(validator, forHTTPHeaderField: "If-Range") }
        lifetime.lock()
        if closed { lifetime.unlock(); return nil }
        session.dataTask(with: request).resume()
        lifetime.unlock()
        completed.wait()
        return valid && bytes.count == range.count ? bytes : nil
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
                    newRequest request: URLRequest, completionHandler: @escaping (URLRequest?) -> Void) { completionHandler(nil) }

    func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive response: URLResponse,
                    completionHandler: @escaping (URLSession.ResponseDisposition) -> Void) {
        guard let http = response as? HTTPURLResponse else { completionHandler(.cancel); return }
        // Check the original header before classifying a 200 as a server
        // without range support. An expired link must not start a full retry.
        let tag = http.value(forHTTPHeaderField: "ETag")
        let date = http.value(forHTTPHeaderField: "Last-Modified")
        guard validContentType(http.value(forHTTPHeaderField: "Content-Type")), validVersion(tag, date)
        else { completionHandler(.cancel); return }
        let extent = http.value(forHTTPHeaderField: "Content-Range")
        if size == 0 && http.statusCode == 200 && extent == nil { unsupported = true }
        guard http.statusCode == 206,
              (http.value(forHTTPHeaderField: "Content-Encoding") ?? "identity").lowercased() == "identity",
              let content = extent?.lowercased().split(separator: "/", omittingEmptySubsequences: false), content.count == 2,
              content[0] == "bytes \(requested.lowerBound)-\(requested.upperBound)",
              content[1].utf8.allSatisfy({ (48...57).contains($0) }), let total = Int(content[1]),
              total > requested.upperBound, size == 0 || size == total else { completionHandler(.cancel); return }
        if let length = http.value(forHTTPHeaderField: "Content-Length"),
           !length.utf8.allSatisfy({ (48...57).contains($0) }) || Int(length) != requested.count {
            completionHandler(.cancel); return
        }
        guard entityTag == nil || entityTag == tag, modified == nil || modified == date else { completionHandler(.cancel); return }
        entityTag = tag
        modified = date
        size = total
        valid = true
        completionHandler(.allow)
    }

    func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive data: Data) {
        guard valid, bytes.count + data.count <= requested.count else { valid = false; dataTask.cancel(); return }
        bytes.append(data)
    }
    func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
        if error != nil { valid = false }
        completed.signal()
    }

    private func copy(to buffer: UnsafeMutableRawPointer, at position: Int64, count: Int) -> Int {
        io.lock(); defer { io.unlock() }
        guard !failed, position >= 0, position < size else { return 0 }
        let offset = Int(position), length = min(count, size - offset)
        var copied = 0
        while copied < length {
            let cursor = offset + copied, base = cursor / blockSize * blockSize
            let block: Data
            if let index = cache.firstIndex(where: { $0.0 == base }) {
                block = cache.remove(at: index).1
            } else {
                guard let next = read(base...(base + min(blockSize, size - base) - 1)) else { failed = true; return 0 }
                block = next
            }
            cache.append((base, block))
            if cache.count > 4 { cache.removeFirst() }
            let start = cursor - base, n = min(length - copied, block.count - start)
            block.copyBytes(to: buffer.advanced(by: copied).assumingMemoryBound(to: UInt8.self), from: start..<(start + n))
            copied += n
        }
        return copied
    }

    func document() throws -> CGPDFDocument {
        guard read(0...0) != nil else { throw BookError.invalid }
        var callbacks = CGDataProviderDirectCallbacks(version: 0, getBytePointer: nil, releaseBytePointer: nil,
            getBytesAtPosition: { info, target, offset, count in
                guard let info else { return 0 }
                return Unmanaged<PDFRanges>.fromOpaque(info).takeUnretainedValue().copy(to: target, at: offset, count: count)
            }, releaseInfo: { info in
                if let info { Unmanaged<PDFRanges>.fromOpaque(info).release() }
            })
        let info = Unmanaged.passRetained(self).toOpaque()
        guard let provider = CGDataProvider(directInfo: info, size: off_t(size), callbacks: &callbacks) else {
            Unmanaged<PDFRanges>.fromOpaque(info).release()
            throw BookError.invalid
        }
        guard let doc = CGPDFDocument(provider), !failed else { throw BookError.invalid }
        return doc
    }
}
