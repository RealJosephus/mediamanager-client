import Foundation

final class TVSocket: NSObject, URLSessionWebSocketDelegate, @unchecked Sendable {
    private let route = TVHTTPRoute.current
    private let event: (TVSocket, String, String?, Int?) -> Void
    private var session: URLSession!
    private var socket: URLSessionWebSocketTask!

    init(_ url: URL, event: @escaping (TVSocket, String, String?, Int?) -> Void) {
        self.event = event
        super.init()
        let config = URLSessionConfiguration.ephemeral
        config.urlCredentialStorage = nil
        config.httpCookieStorage = nil
        config.httpShouldSetCookies = false
        route.configure(config, for: url)
        session = URLSession(configuration: config, delegate: self, delegateQueue: nil)
        socket = session.webSocketTask(with: url)
        socket.maximumMessageSize = 4 * 1024 * 1024
    }

    func start() { socket.resume() }
    func send(_ message: String) {
        socket.send(.string(message)) { [weak self] error in
            if error != nil { self?.failed() }
        }
    }
    func close() {
        socket.cancel(with: .normalClosure, reason: nil)
        session.invalidateAndCancel()
    }

    private func failed() {
        let code = socket.closeCode.rawValue
        event(self, "close", nil, code > 0 ? code : 1006)
    }

    private func read() {
        socket.receive { [weak self] result in
            guard let self else { return }
            switch result {
            case let .success(message):
                if case let .string(text) = message { self.event(self, "message", text, nil) }
                self.read()
            case .failure:
                self.failed()
            }
        }
    }

    func urlSession(_ session: URLSession, webSocketTask: URLSessionWebSocketTask, didOpenWithProtocol protocol: String?) {
        event(self, "open", nil, nil)
        read()
    }

    func urlSession(_ session: URLSession, webSocketTask: URLSessionWebSocketTask, didCloseWith closeCode: URLSessionWebSocketTask.CloseCode,
                    reason: Data?) {
        event(self, "close", nil, closeCode.rawValue)
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) { failed() }

    func urlSession(_ session: URLSession, task: URLSessionTask, didReceive challenge: URLAuthenticationChallenge,
                    completionHandler: @escaping (URLSession.AuthChallengeDisposition, URLCredential?) -> Void) {
        route.authenticate(challenge, completionHandler)
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
                    newRequest request: URLRequest, completionHandler: @escaping (URLRequest?) -> Void) {
        completionHandler(nil)
    }
}
