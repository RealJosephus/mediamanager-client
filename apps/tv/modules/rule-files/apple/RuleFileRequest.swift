import Foundation
import Network

struct RuleFileHead {
    let method: String
    let path: String
    var headers: [String: String] = [:]

    init?(_ bytes: Data) {
        guard let text = String(data: bytes, encoding: .ascii) else { return nil }
        let lines = text.components(separatedBy: "\r\n")
        let request = lines[0].components(separatedBy: " ")
        guard request.count == 3, request[2] == "HTTP/1.1" else { return nil }
        method = request[0]
        path = request[1]
        for line in lines.dropFirst() {
            guard let colon = line.firstIndex(of: ":") else { return nil }
            let name = line[..<colon].lowercased()
            guard !name.isEmpty, name.utf8.allSatisfy({ (97...122).contains($0) || (48...57).contains($0) || $0 == 45 }),
                  headers[name] == nil else { return nil }
            let value = line[line.index(after: colon)...]
            guard value.utf8.allSatisfy({ (32...126).contains($0) || $0 == 9 }) else { return nil }
            headers[name] = value.trimmingCharacters(in: .whitespaces)
        }
    }
}

// One HTTP/1.1 request per socket. Stop at the header boundary to authorize the
// route and its declared length before allocating or reading the rest of a file.
final class RuleFileRequest {
    private let connection: NWConnection
    private var buffer = Data()
    private var closed = false
    private let timer = DispatchSource.makeTimerSource(queue: .main)
    private static let separator = Data("\r\n\r\n".utf8)
    private static let headerLimit = 8192
    var onClose: (() -> Void)?
    private var onSent: ((Bool) -> Void)?

    init(_ connection: NWConnection) {
        self.connection = connection
        timer.schedule(deadline: .now() + 20)
        timer.setEventHandler { [weak self] in self?.close() }
        timer.resume()
        connection.start(queue: .main)
    }

    func close(delivered: Bool = false) {
        guard !closed else { return }
        closed = true
        timer.cancel()
        connection.cancel()
        buffer = Data()
        onClose?()
        onSent?(delivered)
        onClose = nil
        onSent = nil
    }

    private func receive(upTo count: Int, then next: @escaping () -> Void) {
        connection.receive(minimumIncompleteLength: 1, maximumLength: count) { [weak self] data, _, _, error in
            guard let self, !self.closed else { return }
            guard error == nil, let data, !data.isEmpty else { close(); return }
            buffer.append(data)
            next()
        }
    }

    func readHead(_ handle: @escaping (RuleFileHead) -> Void) {
        if let end = buffer.range(of: Self.separator) {
            guard let head = RuleFileHead(buffer[..<end.lowerBound]) else { reject("400 Bad Request"); return }
            buffer.removeSubrange(..<end.upperBound)
            handle(head)
        } else if buffer.count == Self.headerLimit {
            reject("431 Request Header Fields Too Large")
        } else {
            receive(upTo: Self.headerLimit - buffer.count) { self.readHead(handle) }
        }
    }

    // Only a paired sender gets the longer deadline for the binary body.
    func allowBinaryTransfer() { timer.schedule(deadline: .now() + 120) }

    func readBody(length: Int, _ handle: @escaping (Data) -> Void) {
        let remaining = length - buffer.count
        if remaining < 0 { reject("400 Bad Request"); return }
        if remaining == 0 { handle(buffer); return }
        receive(upTo: min(remaining, 64 * 1024)) { self.readBody(length: length, handle) }
    }

    func reject(_ status: String, _ message: String? = nil) {
        reply(status, body: Data((message ?? status).utf8))
    }

    func reply(_ status: String, body: Data, type: String = "text/plain; charset=utf-8",
               filename: String? = nil, sent: ((Bool) -> Void)? = nil) {
        // A form navigation under no-referrer serializes Origin as null.
        // Keep the pairing page's origin on its own POST and nowhere else.
        let referrerPolicy = type.hasPrefix("text/html") ? "same-origin" : "no-referrer"
        var headers = [
            "HTTP/1.1 \(status)", "Content-Length: \(body.count)", "Content-Type: \(type)",
            "Connection: close", "Cache-Control: no-store", "Referrer-Policy: \(referrerPolicy)",
            "X-Content-Type-Options: nosniff",
            "Content-Security-Policy: default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'"
        ]
        if let filename { headers.append("Content-Disposition: attachment; filename=\"\(filename)\"") }
        var response = Data((headers.joined(separator: "\r\n") + "\r\n\r\n").utf8)
        response.append(body)
        onSent = sent
        connection.send(content: response, contentContext: .finalMessage, isComplete: true,
                        completion: .contentProcessed { [weak self] error in self?.close(delivered: error == nil) })
    }
}
