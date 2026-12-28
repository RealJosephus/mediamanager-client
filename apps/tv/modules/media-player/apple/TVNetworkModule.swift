import ExpoModulesCore
import Foundation
import OSLog
import PlaybackBridge
import Security

private enum NetworkPreferences {
    private static let log = Logger(subsystem: "dev.mediamanager.tv", category: "NetworkPreferences")
    private static let key: [String: Any] = [
        kSecClass as String: kSecClassGenericPassword,
        kSecAttrService as String: "dev.mediamanager.tv.outbound",
        kSecAttrAccount as String: "network"
    ]
    private static let lock = NSLock()
    private static var selected: String?

    static func read() -> String? {
        lock.lock(); defer { lock.unlock() }
        return selected
    }

    private static func restore() throws -> String {
        var query = key
        query[kSecReturnData as String] = true
        var item: CFTypeRef?
        let status = SecItemCopyMatching(query as CFDictionary, &item)
        if status == errSecItemNotFound { return #"{"mode":"system","url":"","bypass":""}"# }
        guard status == errSecSuccess else { throw NSError(domain: NSOSStatusErrorDomain, code: Int(status)) }
        guard let bytes = item as? Data, let value = String(data: bytes, encoding: .utf8)
        else { throw URLError(.cannotOpenFile) }
        return value
    }

    private static func persist(_ value: String) throws {
        let changes: [String: Any] = [
            kSecValueData as String: Data(value.utf8),
            kSecAttrAccessible as String: kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
        ]
        var status = SecItemUpdate(key as CFDictionary, changes as CFDictionary)
        if status == errSecItemNotFound {
            status = SecItemAdd(key.merging(changes) { _, value in value } as CFDictionary, nil)
        }
        guard status == errSecSuccess else { throw NSError(domain: NSOSStatusErrorDomain, code: Int(status)) }
    }

    private static func activate(_ value: String) throws -> TVHTTPRoute {
        guard let fields = try JSONSerialization.jsonObject(with: Data(value.utf8)) as? [String: String],
              let mode = fields["mode"], ["manual", "system", "direct"].contains(mode),
              value.withCString({ mm_ios_set_network_proxy($0) }) else { throw URLError(.badURL) }
        if mode == "manual" {
            return try TVHTTPRoute.bridge(String(cString: mm_ios_network_proxy_bridge()),
                                          realm: String(cString: mm_ios_network_proxy_realm()))
        }
        return mode == "direct" ? .direct : .system
    }

    static func configure(_ value: String? = nil) -> Bool {
        lock.lock(); defer { lock.unlock() }
        do {
            let raw = try value ?? restore()
            let route = try activate(raw)
            if let value { try persist(value) }
            selected = raw
            TVHTTPRoute.replace(route)
            return true
        } catch {
            // An error description or a rejected URL could contain proxy credentials.
            let failure = error as NSError
            let operation = value == nil ? "restore" : "save"
            log.error("Network preferences \(operation, privacy: .public) failed \(failure.domain, privacy: .public) \(failure.code, privacy: .public)")
            if let selected, let previous = try? activate(selected) { TVHTTPRoute.replace(previous) }
            return false
        }
    }
}

public final class TVNetworkModule: Module {
    private let lock = NSLock()
    private var sockets: [String: TVSocket] = [:]

    private func lookup(_ id: String, remove: Bool = false) -> TVSocket? {
        lock.lock(); defer { lock.unlock() }
        return remove ? sockets.removeValue(forKey: id) : sockets[id]
    }

    private func open(_ id: String, _ address: String) throws {
        guard let url = URL(string: address), ["ws", "wss"].contains(url.scheme?.lowercased() ?? ""),
              url.host != nil, url.user == nil, url.password == nil, url.fragment == nil else { throw URLError(.badURL) }
        lock.lock()
        guard sockets[id] == nil else { lock.unlock(); throw URLError(.badURL) }
        let socket = TVSocket(url) { [weak self] socket, type, message, code in
            guard let self else { return }
            self.lock.lock()
            let active = self.sockets[id] === socket
            if active && type == "close" { self.sockets[id] = nil }
            self.lock.unlock()
            guard active else { return }
            if type == "close" { socket.close() }
            var body: [String: Any] = ["id": id, "type": type]
            if let code { body["code"] = code }
            if let message { body["data"] = message }
            self.sendEvent("onSocket", body)
        }
        sockets[id] = socket
        lock.unlock()
        socket.start()
    }

    public func definition() -> ModuleDefinition {
        Name("TVNetwork")
        Events("onSocket")
        AsyncFunction("initialize") { () -> Bool in
            TVInstallHTTPProvider { TVNetworkProtocol.configuration() }
            return NetworkPreferences.configure()
        }.runOnQueue(.main)
        Function("readOutboundProxy") { NetworkPreferences.read() }
        AsyncFunction("saveOutboundProxy") { (settings: String) in NetworkPreferences.configure(settings) }
        Function("openSocket") { (id: String, address: String) in try self.open(id, address) }
        Function("sendSocket") { (id: String, message: String) in
            guard let socket = self.lookup(id) else { throw URLError(.notConnectedToInternet) }
            socket.send(message)
        }
        Function("closeSocket") { (id: String) -> Void in self.lookup(id, remove: true)?.close() }
        OnDestroy {
            self.lock.lock()
            let active = Array(self.sockets.values)
            self.sockets.removeAll()
            self.lock.unlock()
            active.forEach { $0.close() }
        }
    }
}
