import Foundation
import Network

// Only short-lived loopback credentials reach URLSession. The native engine
// owns upstream proxy authentication, TLS and destination bypass rules.
public enum TVHTTPRoute: Sendable {
    case system
    case direct
    case manual(port: UInt16, user: String, password: String, realm: String)

    private static let lock = NSLock()
    private static var selected = TVHTTPRoute.system
    public static var current: TVHTTPRoute {
        lock.lock(); defer { lock.unlock() }
        return selected
    }
    static func replace(_ route: TVHTTPRoute) {
        lock.lock(); defer { lock.unlock() }
        selected = route
    }

    static func bridge(_ value: String, realm: String) throws -> TVHTTPRoute {
        guard !realm.isEmpty, let parts = URLComponents(string: value), parts.scheme == "http", parts.host == "127.0.0.1",
              parts.path.isEmpty, parts.query == nil, parts.fragment == nil,
              let number = parts.port, let port = UInt16(exactly: number), port > 0,
              let user = parts.user, !user.isEmpty, let password = parts.password, !password.isEmpty
        else { throw URLError(.badURL) }
        return .manual(port: port, user: user, password: password, realm: realm)
    }

    static func loopback(_ url: URL) -> Bool {
        guard let host = url.host?.lowercased().trimmingCharacters(in: CharacterSet(charactersIn: "[].")) else { return false }
        if host == "localhost" || host.hasSuffix(".localhost") { return true }
        if let address = IPv4Address(host) { return address.rawValue.first == 127 }
        if let address = IPv6Address(host) { return address == .loopback || address.asIPv4?.rawValue.first == 127 }
        return false
    }

    public func configure(_ config: URLSessionConfiguration, for url: URL) {
        switch self {
        case .system:
            if Self.loopback(url) { config.connectionProxyDictionary = [:] }
        case .direct:
            config.connectionProxyDictionary = [:]
        case let .manual(port, user, password, _):
            if #available(tvOS 17.0, *) {
                let endpoint = NWEndpoint.hostPort(host: .ipv4(.loopback), port: NWEndpoint.Port(rawValue: port)!)
                var proxy = ProxyConfiguration(httpCONNECTProxy: endpoint)
                proxy.allowFailover = false
                proxy.applyCredential(username: user, password: password)
                config.proxyConfigurations = [proxy]
            } else {
                // Older tvOS uses CFNetwork's 407 challenge for the bridge.
                config.connectionProxyDictionary = [
                    "HTTPEnable": true, "HTTPProxy": "127.0.0.1", "HTTPPort": Int(port),
                    "HTTPSEnable": true, "HTTPSProxy": "127.0.0.1", "HTTPSPort": Int(port)
                ]
            }
        }
    }

    public func authenticate(_ challenge: URLAuthenticationChallenge,
                             _ completion: @escaping (URLSession.AuthChallengeDisposition, URLCredential?) -> Void) {
        let space = challenge.protectionSpace
        guard case let .manual(port, user, password, realm) = self, space.isProxy(), space.realm == realm,
              space.host == "127.0.0.1", space.port == Int(port),
              space.authenticationMethod == NSURLAuthenticationMethodHTTPBasic else {
            completion(.performDefaultHandling, nil)
            return
        }
        guard challenge.previousFailureCount == 0 else { completion(.cancelAuthenticationChallenge, nil); return }
        completion(.useCredential, URLCredential(user: user, password: password, persistence: .none))
    }
}

// React Native and Expo retain a single session for their lifetime. Give the
// session a per-request protocol so changing profile takes effect without a
// reload. The child's own configuration never contains this protocol.
final class TVNetworkProtocol: URLProtocol, URLSessionDataDelegate, @unchecked Sendable {
    private let route = TVHTTPRoute.current
    private let lock = NSLock()
    private var active: URLSession?
    // URLSession invokes our delegate on a private queue. Deliver protocol
    // events on the client's loading loop in delegate order.
    private var deliver: (@escaping @Sendable () -> Void) -> Void = { $0() }

    static func configuration() -> URLSessionConfiguration {
        let config = URLSessionConfiguration.default
        if let wifiOnly = Bundle.main.object(forInfoDictionaryKey: "ReactNetworkForceWifiOnly") as? Bool {
            config.allowsCellularAccess = !wifiOnly
        }
        config.httpCookieAcceptPolicy = .always
        config.httpCookieStorage = HTTPCookieStorage.shared
        config.protocolClasses = [TVNetworkProtocol.self] + (config.protocolClasses ?? [])
        return config
    }

    override class func canInit(with request: URLRequest) -> Bool {
        guard let url = request.url, ["http", "https"].contains(url.scheme?.lowercased() ?? "") else { return false }
        if case .system = TVHTTPRoute.current { return TVHTTPRoute.loopback(url) }
        return true
    }

    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }

    override func startLoading() {
        guard let url = request.url else {
            client?.urlProtocol(self, didFailWithError: URLError(.badURL))
            return
        }
        let loop = RunLoop.current
        if let mode = loop.currentMode {
            let modes: [RunLoop.Mode] = mode == .default ? [.default] : [mode, .default]
            deliver = { action in loop.perform(inModes: modes, block: action) }
        }
        let config = URLSessionConfiguration.ephemeral
        config.httpShouldSetCookies = false
        config.httpCookieStorage = nil
        config.urlCredentialStorage = nil
        config.urlCache = nil
        if request.timeoutInterval > 0 { config.timeoutIntervalForRequest = request.timeoutInterval }
        route.configure(config, for: url)
        var outgoing = request
        outgoing.setValue(nil, forHTTPHeaderField: "Proxy-Authorization")
        let session = URLSession(configuration: config, delegate: self, delegateQueue: nil)
        let task = session.dataTask(with: outgoing)
        lock.lock()
        active = session
        lock.unlock()
        task.resume()
    }

    private func retire() -> URLSession? {
        lock.lock(); defer { lock.unlock() }
        let session = active
        active = nil
        return session
    }

    private var live: Bool {
        lock.lock(); defer { lock.unlock() }
        return active != nil
    }

    override func stopLoading() { retire()?.invalidateAndCancel() }

    func urlSession(_ session: URLSession, task: URLSessionTask, didReceive challenge: URLAuthenticationChallenge,
                    completionHandler: @escaping (URLSession.AuthChallengeDisposition, URLCredential?) -> Void) {
        route.authenticate(challenge, completionHandler)
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
                    newRequest request: URLRequest, completionHandler: @escaping (URLRequest?) -> Void) {
        // Expo sets this URLProtocol property for both manual and error mode.
        // React Native follows redirects. The parent delegate can decide
        // asynchronously, so stopLoading is too late to fence off the 3xx
        // body from the next response on a following request.
        let keepResponse = URLProtocol.property(forKey: "shouldFollowRedirects", in: self.request) as? Bool == false
        deliver { [self] in
            guard live else { completionHandler(nil); return }
            let retired = keepResponse ? nil : retire()
            client?.urlProtocol(self, wasRedirectedTo: request, redirectResponse: response)
            // Only the parent may open the target. Manual fetch keeps the
            // response for the caller's own destination authorization.
            completionHandler(nil)
            retired?.invalidateAndCancel()
        }
    }

    func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive response: URLResponse,
                    completionHandler: @escaping (URLSession.ResponseDisposition) -> Void) {
        deliver { [self] in
            guard live else { completionHandler(.cancel); return }
            client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
            completionHandler(live ? .allow : .cancel)
        }
    }

    func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive data: Data) {
        deliver { [self] in
            if live { client?.urlProtocol(self, didLoad: data) }
        }
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
        deliver { [self] in
            guard let session = retire() else { return }
            defer { session.finishTasksAndInvalidate() }
            if let error { client?.urlProtocol(self, didFailWithError: error) }
            else { client?.urlProtocolDidFinishLoading(self) }
        }
    }
}
