import Darwin
import Foundation
import Network

// Bind one LAN address, never the wildcard address, a VPN or a cellular interface.
private func lanAddress() -> String? {
    var interfaces: UnsafeMutablePointer<ifaddrs>?
    guard getifaddrs(&interfaces) == 0, let first = interfaces else { return nil }
    defer { freeifaddrs(first) }
    var ipv6: String?
    for entry in sequence(first: first, next: { $0.pointee.ifa_next }) {
        let interface = entry.pointee
        let flags = Int32(interface.ifa_flags)
        guard flags & IFF_UP != 0, flags & IFF_RUNNING != 0,
              String(cString: interface.ifa_name).hasPrefix("en"),
              let addr = interface.ifa_addr else { continue }
        let family = Int32(addr.pointee.sa_family)
        guard family == AF_INET || family == AF_INET6 else { continue }
        var host = [CChar](repeating: 0, count: Int(NI_MAXHOST))
        guard getnameinfo(addr, socklen_t(addr.pointee.sa_len), &host, socklen_t(NI_MAXHOST),
                          nil, 0, NI_NUMERICHOST) == 0 else { continue }
        let value = String(cString: host)
        if family == AF_INET { return value }
        // A scope ID for a link-local IPv6 address is different on the browser's device.
        if ipv6 == nil, !value.contains("%"), !value.hasPrefix("fe80:") { ipv6 = value }
    }
    return ipv6
}

enum RuleFileResult {
    case uploaded(String), downloaded, failed(String)
}

struct RuleFileLabels: Decodable {
    let extensions: String?
    let maxBytes: String?
    let lang, dir, importTitle, exportTitle, opening, cancel, restore, steps: String
    let openError, port, permission, file, utf8, sent, incorrect, lockout, expired, lost: String
    let uploadRules, downloadRules, code, uploadFile, downloadFile, size, sending, unreachable: String

    func isolate(_ value: String) -> String {
        dir == "rtl" ? "\u{2066}" + value + "\u{2069}" : value
    }

    func page(_ template: String, upload: Bool, limit: Int, image: Bool, suffixes: [String]) -> Data {
        let strings = ["lang": lang, "dir": dir, "title": upload ? uploadRules : downloadRules,
                       "action": upload ? uploadFile : downloadFile, "file": file, "code": code,
                       "size": size, "sending": sending, "unreachable": unreachable]
        let types = image ? "image/jpeg,image/png" : suffixes.map { "." + $0 }.joined(separator: ",")
        let accept = types.isEmpty ? "" : " accept=\"\(types)\""
        var html = template.replacingOccurrences(of: "{{fileInput}}", with: upload
            ? "<label>{{file}}<input type=\"file\" name=\"file\"\(accept) required></label>" : "")
            .replacingOccurrences(of: "{{limit}}", with: String(limit))
        // Translations enter text nodes and double-quoted attributes only.
        for (key, value) in strings {
            let escaped = value.replacingOccurrences(of: "&", with: "&amp;")
                .replacingOccurrences(of: "<", with: "&lt;").replacingOccurrences(of: ">", with: "&gt;")
                .replacingOccurrences(of: "\"", with: "&quot;").replacingOccurrences(of: "{", with: "&#123;")
            html = html.replacingOccurrences(of: "{{" + key + "}}", with: escaped)
        }
        return Data(html.utf8)
    }
}

// All callbacks, including listener admission and the one-file claim, run on the
// main queue. A session has no file paths, plugin handles or other host capabilities.
final class RuleFileServer {
    static let fileLimit = 1024 * 1024
    static let lifetimeMinutes = 3
    private let deadline = DispatchTime.now() + .seconds(60 * RuleFileServer.lifetimeMinutes)
    private let code = String(format: "%08u", UInt32.random(in: 0..<100_000_000))
    private let export: Data?
    private let regex: Bool
    private let image: Bool
    private let suffixes: [String]
    private let limit: Int
    private let page: Data
    private let labels: RuleFileLabels
    private var listener: NWListener?
    private var expiry: DispatchSourceTimer?
    private var clients: [ObjectIdentifier: RuleFileRequest] = [:]
    private var authority = ""
    private var attempts = 5
    private var claimed = false
    private var active = true
    var ready: ((String, String) -> Void)?
    var ended: ((RuleFileResult) -> Void)?

    init(text: String?, format: String, labels: RuleFileLabels) throws {
        guard (text?.utf8.count ?? 0) <= Self.fileLimit else { throw CocoaError(.fileReadTooLarge) }
        regex = format == "regex"
        image = format == "image"
        let allowed = format == "file" ? (labels.extensions ?? "").components(separatedBy: ",") : []
        guard allowed.count <= 32, allowed.allSatisfy({ suffix in
            (1...12).contains(suffix.utf8.count) && suffix.utf8.allSatisfy { (97...122).contains($0) || (48...57).contains($0) }
        }) else { throw CocoaError(.fileReadCorruptFile) }
        suffixes = allowed
        guard let maximum = Int(labels.maxBytes ?? "22000000"), (1...22_000_000).contains(maximum) else {
            throw CocoaError(.fileReadCorruptFile)
        }
        limit = image ? 22_500_000 : (allowed.isEmpty ? Self.fileLimit : maximum)
        self.labels = labels
        export = text.map { Data($0.utf8) }
        let bundles = [Bundle.main, Bundle(for: TVRuleFilesModule.self)]
        guard let resource = bundles.compactMap({ $0.url(forResource: "TVRuleFiles", withExtension: "bundle") }).first,
              let url = Bundle(url: resource)?.url(forResource: "Rules", withExtension: "html")
        else { throw CocoaError(.fileNoSuchFile) }
        page = labels.page(try String(contentsOf: url, encoding: .utf8), upload: text == nil, limit: limit, image: image, suffixes: allowed)
    }

    func start() throws {
        let tcp = NWParameters.tcp
        #if targetEnvironment(simulator)
        // The simulator shares its host's network stack. A browser on that
        // host reaches the TV over lo0, even when en0 advertises a LAN IP.
        // Never publish the simulated TV's pairing session to the host LAN.
        let address = "127.0.0.1"
        tcp.requiredInterfaceType = .loopback
        #else
        guard let address = lanAddress() else { throw URLError(.notConnectedToInternet) }
        tcp.acceptLocalOnly = true
        #endif
        tcp.requiredLocalEndpoint = .hostPort(host: NWEndpoint.Host(address), port: .any)
        let listener = try NWListener(using: tcp)
        self.listener = listener
        listener.stateUpdateHandler = { [weak self, weak listener] state in
            guard let self, self.active, !self.claimed else { return }
            switch state {
            case .ready:
                guard let port = listener?.port else { finish(.failed(labels.port)); return }
                authority = (address.contains(":") ? "[\(address)]" : address) + ":\(port.rawValue)"
                ready?("http://" + authority, code)
            case .failed:
                finish(.failed(labels.permission))
            default: break
            }
        }
        listener.newConnectionHandler = { [weak self] connection in
            guard let self, self.active, !self.claimed, !self.authority.isEmpty, self.clients.count < 4 else { connection.cancel(); return }
            let client = RuleFileRequest(connection)
            let key = ObjectIdentifier(client)
            clients[key] = client
            client.onClose = { [weak self] in self?.clients.removeValue(forKey: key) }
            client.readHead { [weak self, weak client] head in
                if let self, let client { route(head, client) }
            }
        }
        let timer = DispatchSource.makeTimerSource(queue: .main)
        timer.schedule(deadline: deadline)
        timer.setEventHandler { [weak self] in self?.expire() }
        expiry = timer
        timer.resume()
        listener.start(queue: .main)
    }

    private func route(_ head: RuleFileHead, _ client: RuleFileRequest) {
        let headers = head.headers
        guard headers["host"] == authority, headers["origin"].map({ $0 == "http://" + authority }) ?? true
        else { client.reject("403 Forbidden"); return }
        guard headers["transfer-encoding"] == nil, headers["content-encoding"] == nil else { client.reject("400 Bad Request"); return }
        if head.method == "GET", head.path == "/", (headers["content-length"] ?? "0") == "0" {
            client.readBody(length: 0) { _ in client.reply("200 OK", body: self.page, type: "text/html; charset=utf-8") }
            return
        }
        let upload = export == nil
        guard head.method == "POST", head.path == (upload ? "/upload" : "/download") else { client.reject("404 Not Found"); return }
        guard let length = headers["content-length"] else { client.reject("411 Length Required"); return }
        guard !length.isEmpty, length.utf8.allSatisfy({ (48...57).contains($0) }) else { client.reject("400 Bad Request"); return }
        guard let count = Int(length), count <= (upload ? limit : 13) else { client.reject("413 Content Too Large"); return }
        if upload {
            guard headers["x-pairing-code"] == code else { wrongCode(client); return }
            let suffix = headers["x-file-extension"] ?? ""
            if !suffixes.isEmpty && (!suffixes.contains(suffix) || count == 0) {
                client.reject("422 Unprocessable Content", labels.utf8)
                return
            }
            if image || !suffixes.isEmpty { client.allowBinaryTransfer() }
            client.readBody(length: count) { data in
                let text: String
                if self.image {
                    guard data.starts(with: [0xff, 0xd8, 0xff]) || data.starts(with: [137, 80, 78, 71, 13, 10, 26, 10])
                    else { client.reject("422 Unprocessable Content", self.labels.utf8); return }
                    text = data.base64EncodedString()
                } else if !self.suffixes.isEmpty {
                    text = suffix + ":" + data.base64EncodedString()
                } else {
                    // Match TextDecoder's handling of a UTF-8 BOM from desktop editors.
                    let bytes = data.starts(with: [0xef, 0xbb, 0xbf]) ? data.dropFirst(3) : data
                    guard let value = String(data: bytes, encoding: .utf8) else { client.reject("422 Unprocessable Content", self.labels.utf8); return }
                    text = value
                }
                guard self.claim(client) else { return }
                client.reply("200 OK", body: Data(self.labels.sent.utf8),
                             sent: { self.sent($0, .uploaded(text)) })
            }
        } else if let export {
            let type = headers["content-type"]?.components(separatedBy: ";").first?.trimmingCharacters(in: .whitespaces)
            guard type?.lowercased() == "application/x-www-form-urlencoded" else { client.reject("415 Unsupported Media Type"); return }
            client.readBody(length: count) { data in
                guard data == Data(("code=" + self.code).utf8) else { self.wrongCode(client); return }
                guard self.claim(client) else { return }
                client.reply("200 OK", body: export, type: self.regex ? "text/plain; charset=utf-8" : "application/json",
                             filename: self.regex ? "rules.txt" : "rules.json", sent: { self.sent($0, .downloaded) })
            }
        }
    }

    private func wrongCode(_ client: RuleFileRequest) {
        attempts -= 1
        let message = labels.incorrect
        if attempts > 0 { client.reject("403 Forbidden", message); return }
        guard claim(client) else { return }
        let reason = labels.lockout
        client.reply("403 Forbidden", body: Data(reason.utf8), sent: { _ in self.finish(.failed(reason)) })
    }

    private func expire() { finish(.failed(labels.expired)) }

    private func claim(_ winner: RuleFileRequest) -> Bool {
        guard active && !claimed else { return false }
        guard DispatchTime.now() < deadline else { expire(); return false }
        claimed = true
        listener?.cancel()
        for client in Array(clients.values) where client !== winner { client.close() }
        return true
    }

    private func sent(_ delivered: Bool, _ result: RuleFileResult) {
        finish(delivered ? result : .failed(labels.lost))
    }

    private func finish(_ result: RuleFileResult) {
        guard active else { return }
        let notify = ended
        stop()
        notify?(result)
    }

    func stop() {
        active = false
        ready = nil
        ended = nil
        expiry?.cancel()
        listener?.cancel()
        for client in Array(clients.values) { client.close() }
    }
}
