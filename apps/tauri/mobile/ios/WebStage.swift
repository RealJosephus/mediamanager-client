import CryptoKit
import Darwin
import UIKit
import WebKit
import Security
import WebExtensions

struct WebStageRequest: Decodable {
    struct Profile: Decodable { let id: String; let ephemeral: Bool }
    struct Permission: Decodable { let origin: String; let popups, downloads: Bool }
    let permissions: [Permission]?
    struct Bounds: Decodable { let x, y, width, height: UInt32 }
    let operation: String
    let tool: String?
    let scope, profileId, id, tabId, url, text: String?
    let kind, site: String?
    let extensionLabels: [String: String]?
    let hosts, ids: [String]?
    let page, fileName, revision: String?
    let offset, expectedBytes, length: Int?
    let compiled: String?
    let initialization: String?
    let acceptLanguage: String?
    let siteHosts: [String]?
    struct AuthProbe: Decodable { let origin: String; let cookieNames: [String] }
    let authProbe: AuthProbe?
    let contentMode: String?
    let userAgent: String?
    let ruleCount: Int?
    let hours: Int?
    let backwards: Bool?
    let allow: Bool?
    let occluded, pauseMedia: Bool?
    let profile: Profile?
    let bounds: Bounds?
    let clip: [Int]?
}

private func validKey(_ key: String) -> Bool {
    key.utf8.count == 32 && key.utf8.allSatisfy { (48...57).contains($0) || (97...102).contains($0) }
}

private func webURL(_ url: URL?) -> URL? {
    guard let url, url.absoluteString.utf8.count <= 32768, let scheme = url.scheme?.lowercased(),
          ["http", "https"].contains(scheme), let raw = url.host, url.user == nil, url.password == nil else { return nil }
    let host = raw.lowercased().trimmingCharacters(in: CharacterSet(charactersIn: "."))
    if host.isEmpty || ["ipc.localhost", "tauri.localhost", "asset.localhost", "settings-frame.localhost"].contains(host) { return nil }
    return url
}

private func downloadURL(_ url: URL?) -> URL? {
    if let url, url.scheme == "blob" {
        return webURL(URL(string: String(url.absoluteString.dropFirst(5)))) == nil ? nil : url
    }
    return webURL(url)
}

private func siteOrigin(_ url: URL?) -> String? {
    let source = url?.scheme == "blob" ? URL(string: String((url?.absoluteString ?? "").dropFirst(5))) : url
    guard let address = webURL(source), let scheme = address.scheme?.lowercased(), let host = address.host?.lowercased() else { return nil }
    let domain = host.contains(":") && !host.hasPrefix("[") ? "[\(host)]" : host
    let port = address.port.flatMap { $0 == (scheme == "https" ? 443 : 80) ? nil : ":\($0)" } ?? ""
    return "\(scheme)://\(domain)\(port)"
}

@MainActor private final class Partition {
    let store: WKWebsiteDataStore
    let ephemeral: Bool
    var extensions: AnyObject?

    init(id: UUID, ephemeral: Bool) {
        self.ephemeral = ephemeral
        if ephemeral { store = .nonPersistent() }
        else if #available(iOS 17.0, *) { store = WKWebsiteDataStore(forIdentifier: id) }
        else { store = .default() }
    }

    func invalidate() {
        if #available(iOS 18.4, *) { (extensions as? MMWebExtensions)?.invalidate() }
        extensions = nil
    }

    func configuration() -> WKWebViewConfiguration {
        let config = WKWebViewConfiguration()
        config.websiteDataStore = store
        // Keep WebKit's platform UA without an application name or build suffix.
        config.applicationNameForUserAgent = ""
        config.allowsInlineMediaPlayback = true
        config.allowsPictureInPictureMediaPlayback = false
        config.preferences.javaScriptCanOpenWindowsAutomatically = false
        if #available(iOS 15.4, *) { config.preferences.isElementFullscreenEnabled = true }
        if #available(iOS 18.4, *) { (extensions as? MMWebExtensions)?.configure(config) }
        return config
    }

    func manageData(_ request: WebStageRequest, completion: @escaping (Result<[String: Any], Error>) -> Void) throws {
        let all = WKWebsiteDataStore.allWebsiteDataTypes()
        if request.operation == "webDataSites" {
            store.fetchDataRecords(ofTypes: all) { records in
                completion(.success(["items": records.map { $0.displayName }]))
            }
            return
        }
        let types: Set<String>
        switch request.kind {
        case "cookies": types = [WKWebsiteDataTypeCookies]
        case "cache": types = [WKWebsiteDataTypeDiskCache, WKWebsiteDataTypeMemoryCache]
        case "storage": types = [WKWebsiteDataTypeLocalStorage, WKWebsiteDataTypeSessionStorage,
                                  WKWebsiteDataTypeIndexedDBDatabases, WKWebsiteDataTypeWebSQLDatabases,
                                  WKWebsiteDataTypeOfflineWebApplicationCache, WKWebsiteDataTypeFetchCache,
                                  WKWebsiteDataTypeServiceWorkerRegistrations]
        case "all": types = all
        default: throw NativePlaybackError("Unknown web data type")
        }
        if let site = request.site {
            guard !site.isEmpty, request.hours == nil else { throw NativePlaybackError("Invalid site selection") }
            store.fetchDataRecords(ofTypes: types) { [store] records in
                let selected = records.filter { $0.displayName == site }
                if selected.isEmpty { completion(.failure(NativePlaybackError("No matching stored data"))); return }
                store.removeData(ofTypes: types, for: selected) { completion(.success([:])) }
            }
        } else {
            let from: Date
            if let hours = request.hours {
                guard [1, 24, 168, 672].contains(hours) else { throw NativePlaybackError("Invalid time range") }
                from = Date(timeIntervalSinceNow: -3600 * Double(hours))
            } else { from = .distantPast }
            store.removeData(ofTypes: types, modifiedSince: from) { completion(.success([:])) }
        }
    }
}

// The page world cannot call this handler. It accepts only hit-test data, never commands.
@MainActor private final class PageTarget: NSObject, WKScriptMessageHandler {
    static let world = WKContentWorld.world(name: "dev.mediamanager.hittest")
    weak var owner: WebTab?

    func install(_ controller: WKUserContentController) {
        let script = """
        (() => {
          let timer, last = -Infinity;
          function cancel() { clearTimeout(timer); }
          function hit(event) {
            if (!event.isTrusted) return;
            const path = event.composedPath(), node = path.find(n => n instanceof Element);
            if (!node || node.isContentEditable || node.closest('input,textarea,select') ||
                !getSelection()?.isCollapsed) return;
            const link = path.find(n => n.matches?.('a[href],area[href]'));
            const media = path.find(n => n.matches?.('video,audio,img'));
            if (link || media) return [String(link?.href || ''), String(media?.currentSrc || media?.src || '')];
          }
          function submit(parts) {
            cancel();
            if (!parts || performance.now() - last < 650) return;
            last = performance.now();
            window.webkit.messageHandlers.pageTarget.postMessage(parts);
          }
          addEventListener('contextmenu', event => {
            const parts = hit(event);
            if (parts) { event.preventDefault(); submit(parts); }
          }, true);
          addEventListener('touchstart', event => {
            cancel();
            const parts = event.touches.length === 1 && hit(event);
            if (parts) timer = setTimeout(() => submit(parts), 520);
          }, {capture:true, passive:true});
          for (const name of ['touchend','touchcancel','touchmove','pagehide','scroll'])
            addEventListener(name, cancel, {capture:true, passive:true});
        })();
        """
        controller.add(self, contentWorld: Self.world, name: "pageTarget")
        controller.addUserScript(WKUserScript(source: script, injectionTime: .atDocumentStart,
                                              forMainFrameOnly: false, in: Self.world))
    }

    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        guard let owner, owner.view === message.webView, let parts = message.body as? [String],
              parts.count == 2, parts.allSatisfy({ $0.utf8.count <= 32768 }) else { return }
        owner.menu(link: URL(string: parts[0]), media: URL(string: parts[1]))
    }
}

@MainActor private final class WebTab: NSObject, WKNavigationDelegate, WKUIDelegate {
    let profile: String
    let view: WKWebView
    weak var stage: WebStage?
    var requested: URL
    var popups: [String] = []
    private var scriptLink: String?
    private var certificate: [String: String]?
    private var answerCertificate: ((Bool) -> Void)?

    func resolveCertificate(id: String?, allow: Bool) throws {
        guard let id, certificate?["id"] == id, let answerCertificate else {
            throw NativePlaybackError("Certificate request expired")
        }
        certificate = nil
        self.answerCertificate = nil
        answerCertificate(allow)
    }

    func cancelCertificate() {
        if let id = certificate?["id"] { try? resolveCertificate(id: id, allow: false) }
    }

    func webView(_ webView: WKWebView, didReceive challenge: URLAuthenticationChallenge,
                 completionHandler: @escaping (URLSession.AuthChallengeDisposition, URLCredential?) -> Void) {
        let space = challenge.protectionSpace
        guard space.authenticationMethod == NSURLAuthenticationMethodServerTrust, let trust = space.serverTrust else {
            completionHandler(.performDefaultHandling, nil)
            return
        }
        var error: CFError?
        if SecTrustEvaluateWithError(trust, &error) {
            completionHandler(.performDefaultHandling, nil)
            return
        }
        guard certificate == nil, !crashed, requested.scheme == "https", permits(requested),
              requested.host?.lowercased() == space.host.lowercased(), (requested.port ?? 443) == space.port else {
            completionHandler(.cancelAuthenticationChallenge, nil)
            return
        }
        let reason: String
        switch error.map({ CFErrorGetCode($0) }) ?? 0 {
        case Int(errSecCertificateExpired): reason = "expired"
        case Int(errSecCertificateNotValidYet): reason = "early"
        case Int(errSecHostNameMismatch): reason = "mismatch"
        case Int(errSecCertificateRevoked): reason = "revoked"
        default: reason = "invalid"
        }
        let host = space.host.contains(":") && !space.host.hasPrefix("[") ? "[\(space.host)]" : space.host
        let address = space.port == 443 ? host : "\(host):\(space.port)"
        certificate = ["id": UUID().uuidString, "host": address, "reason": reason]
        answerCertificate = { allow in
            if allow { completionHandler(.useCredential, URLCredential(trust: trust)) }
            else { completionHandler(.cancelAuthenticationChallenge, nil) }
        }
    }
    private var contextMenu: [String: String]?
    private var lastMenu: TimeInterval = 0

    func menu(link: URL?, media: URL?) {
        guard !crashed, !view.isLoading, !view.isHidden, view.isUserInteractionEnabled else { return }
        let now = ProcessInfo.processInfo.systemUptime
        if now - lastMenu < 0.65 && contextMenu == nil { return }
        var targets = contextMenu ?? [:]
        if let link = webURL(link) { targets["link"] = link.absoluteString }
        if let media = webURL(media) { targets["media"] = media.absoluteString }
        guard !targets.isEmpty else { return }
        lastMenu = now
        contextMenu = targets
    }
    private var findResult: [String: Any]?
    private var findRevision = 0

    func clearMatches() {
        findRevision += 1
        findResult = nil
        view.find("", configuration: WKFindConfiguration()) { _ in }
        view.evaluateJavaScript("getSelection()?.removeAllRanges()", completionHandler: nil)
    }

    func find(_ text: String, backwards: Bool) throws {
        guard !text.isEmpty, text.utf16.count <= 4096 else { throw NativePlaybackError("Invalid search text") }
        let options = WKFindConfiguration()
        options.backwards = backwards
        options.wraps = true
        findRevision += 1
        let revision = findRevision
        findResult = ["query": text]
        view.find(text, configuration: options) { [weak self] result in
            guard let self, self.findRevision == revision else { return }
            self.findResult = ["query": text, "found": result.matchFound]
        }
    }
    var crashed = false
    let sites: [String]?
    var acceptLanguage: String?

    func load(_ url: URL) {
        var request = URLRequest(url: url)
        if let value = acceptLanguage, value.utf8.count <= 2304,
           value.utf8.allSatisfy({ (32...126).contains($0) }) {
            request.setValue(value, forHTTPHeaderField: "Accept-Language")
        }
        view.load(request)
    }
    let probe: WebStageRequest.AuthProbe?

    func permits(_ address: URL?) -> Bool {
        guard let url = webURL(address), let name = url.host?.lowercased() else { return false }
        guard let sites else { return true }
        guard url.scheme?.lowercased() == "https", url.port == nil || url.port == 443 else { return false }
        return sites.contains { rule in
            if rule.hasPrefix("*.") { return name == String(rule.dropFirst(2)) || name.hasSuffix(String(rule.dropFirst())) }
            return name == rule
        }
    }

    init(profile: String, partition: Partition, stage: WebStage, url: URL, initialization: String?,
         sites: [String]?, contentMode: String?, probe: WebStageRequest.AuthProbe?) throws {
        self.probe = probe
        self.profile = profile
        self.sites = sites
        self.stage = stage
        requested = url
        let configuration = partition.configuration()
        let target = PageTarget()
        target.install(configuration.userContentController)
        switch contentMode ?? "auto" {
        case "desktop", "hybrid-watch": configuration.defaultWebpagePreferences.preferredContentMode = .desktop
        case "mobile": configuration.defaultWebpagePreferences.preferredContentMode = .mobile
        case "auto": break
        default: throw NativePlaybackError("Unknown web layout")
        }
        if let source = initialization {
            guard source.utf8.count <= 16 * 1024 * 1024 else { throw NativePlaybackError("Script installation too large") }
            configuration.userContentController.addUserScript(WKUserScript(source: source, injectionTime: .atDocumentStart,
                                                                            forMainFrameOnly: true))
        }
        view = WKWebView(frame: .zero, configuration: configuration)
        super.init()
        target.owner = self
        guard permits(url) else { throw NativePlaybackError("Address outside workspace") }
        view.navigationDelegate = self
        view.uiDelegate = self
        view.allowsBackForwardNavigationGestures = false
        view.scrollView.contentInsetAdjustmentBehavior = .never
        view.isHidden = true
        if #available(iOS 16.0, *) {
            fullscreenObservation = view.observe(\.fullscreenState) { [weak self] _, _ in
                DispatchQueue.main.async { [weak self] in
                    guard let self else { return }
                    self.stage?.displayChanged(self)
                }
            }
        }
    }

    private var fullscreenObservation: NSKeyValueObservation?
    var ownsDisplay: Bool {
        if #available(iOS 16.0, *) { return view.fullscreenState != .notInFullscreen }
        return stage?.movedByWebKit(self) == true
    }

    func exitFullscreen() {
        view.closeAllMediaPresentations(completionHandler: nil)
    }

    private var suspended = false
    func cover() {
        if ownsDisplay { exitFullscreen() }
        view.endEditing(true)
        view.isUserInteractionEnabled = false
        view.accessibilityElementsHidden = true
        view.alpha = 0
    }

    func hide() {
        cover()
        view.isHidden = true
        if !suspended {
            view.setAllMediaPlaybackSuspended(true, completionHandler: nil)
            suspended = true
        }
    }

    func reveal() {
        view.isHidden = false
        view.alpha = 1
        view.accessibilityElementsHidden = false
        view.isUserInteractionEnabled = true
        if suspended {
            view.setAllMediaPlaybackSuspended(false, completionHandler: nil)
            suspended = false
        }
    }

    func close() {
        cancelCertificate()
        fullscreenObservation = nil
        exitFullscreen()
        hide()
        view.stopLoading()
        view.navigationDelegate = nil
        view.uiDelegate = nil
        view.configuration.userContentController.removeScriptMessageHandler(forName: "pageTarget", contentWorld: PageTarget.world)
        view.removeFromSuperview()
    }

    func snapshot() -> [String: Any] {
        defer { popups.removeAll(); contextMenu = nil; scriptLink = nil }
        var state: [String: Any] = ["url": (webURL(view.url) ?? requested).absoluteString,
                "title": String((view.title ?? "").prefix(512)), "loading": view.isLoading || certificate != nil,
                "canGoBack": view.canGoBack, "canGoForward": view.canGoForward,
                "crashed": crashed, "popups": popups]
        if let certificate { state["certificate"] = certificate }
        if #available(iOS 16.0, *) { state["nativeFullscreen"] = !crashed && ownsDisplay }
        if let contextMenu { state["contextMenu"] = contextMenu }
        if let scriptLink { state["scriptLink"] = scriptLink }
        if let findResult { state["matches"] = findResult }
        return state
    }

    func webView(_ webView: WKWebView, contextMenuConfigurationForElement elementInfo: WKContextMenuElementInfo,
                 completionHandler: @escaping (UIContextMenuConfiguration?) -> Void) {
        menu(link: elementInfo.linkURL, media: nil)
        completionHandler(nil)
    }

    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        crashed = true
        exitFullscreen()
        stage?.displayChanged(self)
    }

    func webView(_ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration,
                 for navigationAction: WKNavigationAction, windowFeatures: WKWindowFeatures) -> WKWebView? {
        if let url = webURL(navigationAction.request.url), permits(url), popups.count < 8,
           stage?.allows(profile, webView.url ?? requested, popups: true) == true {
            if sites == nil { popups.append(url.absoluteString) }
            else if !crashed && !webView.isHidden { webView.load(navigationAction.request) }
        }
        return nil
    }

    func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction,
                 decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        if sites == nil, action.targetFrame?.isMainFrame == true,
           let url = webURL(action.request.url), permits(url), url.scheme == "https",
           url.path.lowercased().hasSuffix(".user.js") {
            scriptLink = url.absoluteString
            decisionHandler(.cancel)
            return
        }
        if action.shouldPerformDownload {
            decisionHandler(mayDownload(action.request.url) ? .download : .cancel)
            return
        }
        if action.targetFrame?.isMainFrame == false { decisionHandler(.allow); return }
        if action.targetFrame != nil, let url = webURL(action.request.url), permits(url) {
            cancelCertificate()
            requested = url
            stage?.applyFilter(self, url: url)
        }
        decisionHandler(permits(action.request.url) ? .allow : .cancel)
    }

    func webView(_ webView: WKWebView, didCommit navigation: WKNavigation!) {
        if ownsDisplay { exitFullscreen() }
        contextMenu = nil
        lastMenu = 0
        if findResult != nil { clearMatches() }
        if let url = webURL(webView.url) { stage?.applyFilter(self, url: url) }
    }

    func webView(_ webView: WKWebView, decidePolicyFor response: WKNavigationResponse,
                 decisionHandler: @escaping (WKNavigationResponsePolicy) -> Void) {
        let disposition = (response.response as? HTTPURLResponse)?.value(forHTTPHeaderField: "Content-Disposition")
        if sites != nil && response.isForMainFrame && !permits(response.response.url) {
            decisionHandler(.cancel)
            return
        }
        if !response.canShowMIMEType || disposition?.lowercased().hasPrefix("attachment") == true {
            decisionHandler(mayDownload(response.response.url) ? .download : .cancel)
        } else { decisionHandler(.allow) }
    }

    private func mayDownload(_ url: URL?) -> Bool {
        guard let stage, let target = downloadURL(url) else { return false }
        return stage.allows(profile, view.url ?? requested) && stage.allows(profile, target)
    }

    func webView(_ webView: WKWebView, navigationAction: WKNavigationAction, didBecome download: WKDownload) {
        stage?.receive(download, profile: profile)
    }

    func webView(_ webView: WKWebView, navigationResponse: WKNavigationResponse, didBecome download: WKDownload) {
        stage?.receive(download, profile: profile)
    }
}

@MainActor final class WebStage: NSObject, WKDownloadDelegate {
    static var capabilities: [String: Any] {
        if !supportsStores { return ["namedProfiles": false, "privateProfiles": true, "documentScripts": true, "downloadTargets": "http", "pageTools": ["print", "screenshot"], "menuClip": true] }
        let kinds = ["all", "cookies", "storage", "cache"]
        let extensions: Bool
        if #available(iOS 18.4, *) { extensions = true } else { extensions = false }
        return ["namedProfiles": supportsStores, "privateProfiles": true, "documentScripts": true, "webExtensions": extensions, "downloadTargets": "http",
                "pageTools": ["print", "screenshot"], "menuClip": true,
                "dataRemoval": ["kinds": kinds, "recent": kinds, "bySite": kinds, "siteScope": "record"] as [String: Any]]
    }
    static var supportsStores: Bool {
        if #available(iOS 17.0, *) { return true }
        return false
    }

    private weak var panel: WKWebView?
    private let scope: String
    private var tabs: [String: WebTab] = [:]
    private var partitions: [String: Partition] = [:]
    private var permissions: [String: [String: WebStageRequest.Permission]] = [:]
    private var filter: WKContentRuleList?
    private var filterRevision = 0
    private var filterExceptions: [String: Set<String>] = [:]

    fileprivate func applyFilter(_ item: WebTab, url: URL) {
        let content = item.view.configuration.userContentController
        content.removeAllContentRuleLists()
        guard let filter, let host = url.host?.lowercased(), filterExceptions[item.profile]?.contains(host) != true else { return }
        content.add(filter)
    }

    private func refreshFilters() {
        for item in tabs.values { applyFilter(item, url: item.view.url ?? item.requested) }
    }

    fileprivate func allows(_ profile: String, _ url: URL?, popups: Bool = false) -> Bool {
        guard let origin = siteOrigin(url) else { return false }
        guard let rule = permissions[profile]?[origin] else { return true }
        return popups ? rule.popups : rule.downloads
    }
    private var visible: String?
    private var transfers: [ObjectIdentifier: Transfer] = [:]

    @MainActor private final class Transfer {
        let download: WKDownload
        let profile: String
        let id = UUID().uuidString.replacingOccurrences(of: "-", with: "").lowercased()
        var name = "download"
        var url = ""
        var destination: URL?
        var status = "downloading"
        var mime = ""
        var finalBytes: Int64?

        init(_ download: WKDownload, profile: String) {
            self.download = download
            self.profile = profile
        }

        func snapshot() -> [String: Any] {
            let progress = download.progress
            var data: [String: Any] = ["id": id, "profileId": profile, "fileName": name, "url": url, "mimeType": mime,
                "status": status, "receivedBytes": finalBytes ?? max(0, progress.completedUnitCount),
                "readableInClient": status == "completed" && WebStage.readable(name),
                "playableInClient": status == "completed" && WebStage.playable(name)]
            if progress.totalUnitCount > 0 { data["totalBytes"] = progress.totalUnitCount }
            return data
        }
    }

    init(panel: WKWebView, scope: String) {
        self.panel = panel
        self.scope = scope
    }

    func shutdown() {
        for partition in partitions.values { partition.invalidate() }
        for tab in tabs.values { tab.close() }
        for item in transfers.values where item.status == "downloading" { item.download.cancel { _ in } }
        transfers.removeAll()
        tabs.removeAll()
        partitions.removeAll()
        permissions.removeAll()
        filterRevision += 1
        filter = nil
        filterExceptions.removeAll()
        visible = nil
    }

    private func identifier(_ profile: String) -> UUID {
        let bytes = Array(SHA256.hash(data: Data((scope + "\0" + profile).utf8)).prefix(16))
        return UUID(uuid: (bytes[0],bytes[1],bytes[2],bytes[3],bytes[4],bytes[5],bytes[6],bytes[7],
                           bytes[8],bytes[9],bytes[10],bytes[11],bytes[12],bytes[13],bytes[14],bytes[15]))
    }

    private func tab(_ key: String) throws -> WebTab {
        guard let tab = tabs[key] else { throw NativePlaybackError("Unknown web viewport") }
        return tab
    }

    fileprivate func movedByWebKit(_ tab: WebTab) -> Bool {
        guard let visible, tabs[visible] === tab, let parent = panel?.superview else { return false }
        return tab.view.superview !== parent
    }

    private var lastBounds: WebStageRequest.Bounds?
    fileprivate func displayChanged(_ tab: WebTab) {
        guard let visible, tabs[visible] === tab else { return }
        if !tab.ownsDisplay, !tab.crashed, let bounds = lastBounds {
            try? present(visible, bounds: bounds)
        }
        panel?.evaluateJavaScript("window.dispatchEvent(new Event('host-web-display'))", completionHandler: nil)
    }

    private func present(_ key: String, bounds: WebStageRequest.Bounds?, occluded: Bool = false) throws {
        if let old = visible, old != key { tabs[old]?.hide(); visible = nil }
        if key.isEmpty { return }
        if #available(iOS 18.4, *) {
            let active = try tab(key)
            (partitions[active.profile]?.extensions as? MMWebExtensions)?.activate(active.view)
        }
        if occluded {
            lastBounds = nil
            try tab(key).cover()
            visible = key
            return
        }
        guard let panel, let parent = panel.superview, let bounds else { throw NativePlaybackError("Missing web viewport") }
        let tab = try tab(key)
        lastBounds = bounds
        // WebKit temporarily moves the view into its own fullscreen window.
        if tab.ownsDisplay { return }
        let scale = panel.window?.screen.scale ?? UIScreen.main.scale
        let rect = CGRect(x: CGFloat(bounds.x) / scale, y: CGFloat(bounds.y) / scale,
                          width: CGFloat(bounds.width) / scale, height: CGFloat(bounds.height) / scale).intersection(panel.bounds)
        guard !rect.isEmpty else { throw NativePlaybackError("Invalid web viewport") }
        tab.view.frame = panel.convert(rect, to: parent)
        if tab.view.superview !== parent || !tab.view.isUserInteractionEnabled {
            parent.insertSubview(tab.view, aboveSubview: panel)
            tab.view.isUserInteractionEnabled = true
        }
        tab.reveal()
        visible = key
    }

    func handle(_ request: WebStageRequest, play: (URL) throws -> Void,
                completion: @escaping (Result<[String: Any], Error>) -> Void) throws {
        let key = request.tabId ?? ""
        let profile = request.profileId ?? request.profile?.id ?? "default"
        guard profile == "default" || validKey(profile) else { throw NativePlaybackError("Invalid profile") }
        let id = request.id ?? ""
        switch request.operation {
        case "extensions":
            guard #available(iOS 18.4, *), let info = request.profile, info.id == profile, !info.ephemeral,
                  let kind = request.kind else { throw NativePlaybackError("Extensions unavailable") }
            let partition = partitions[profile] ?? Partition(id: identifier(profile), ephemeral: false)
            guard !partition.ephemeral else { throw NativePlaybackError("Profile mode mismatch") }
            partitions[profile] = partition
            let manager = partition.extensions as? MMWebExtensions ??
                MMWebExtensions(identifier: identifier(profile), store: partition.store)
            partition.extensions = manager
            manager.localizedLabels = request.extensionLabels ?? [:]
            let target = tabs[key]
            if kind == "perform" && (target?.profile != profile || target?.sites != nil || target?.crashed != false) {
                throw NativePlaybackError("Extension tab changed")
            }
            manager.request(kind, identifier: request.id, view: target?.view, presenter: panel?.window?.rootViewController) { result, failure in
                if let result { completion(.success(result)) }
                else { completion(.failure(NativePlaybackError(failure ?? "Extension request failed"))) }
            }
            return
        case "setFilterExceptions":
            guard let hosts = request.hosts else { throw NativePlaybackError("Missing filter domains") }
            filterExceptions[profile] = Set(hosts)
            refreshFilters()
        case "setFilterRules":
            guard let source = request.compiled, let count = request.ruleCount else { throw NativePlaybackError("Missing content rules") }
            filterRevision += 1
            let revision = filterRevision
            if count == 0 {
                filter = nil
                refreshFilters()
                completion(.success(["ruleCount": 0]))
                return
            }
            WKContentRuleListStore.default().compileContentRuleList(forIdentifier: "dev.mediamanager.subscriptions",
                                                                    encodedContentRuleList: source) { [weak self] rules, error in
                guard let self, self.filterRevision == revision else {
                    completion(.failure(NativePlaybackError("Filter update superseded")))
                    return
                }
                if let error { completion(.failure(error)); return }
                guard let rules else { completion(.failure(NativePlaybackError("WebKit rejected this filter subscription"))); return }
                self.filter = rules
                self.refreshFilters()
                completion(.success(["ruleCount": count]))
            }
            return
        case "setSitePermissions":
            guard let rules = request.permissions else { throw NativePlaybackError("Missing permissions") }
            var next: [String: WebStageRequest.Permission] = [:]
            for rule in rules {
                guard siteOrigin(URL(string: rule.origin)) == rule.origin, next[rule.origin] == nil else {
                    throw NativePlaybackError("Invalid permission origin")
                }
                next[rule.origin] = rule
            }
            permissions[profile] = next
        case "webDataSites", "clearWebData":
            guard Self.supportsStores else { throw NativePlaybackError("Cannot erase a shared WebKit store") }
            guard let info = request.profile, info.id == profile, !(profile == "default" && info.ephemeral),
                  profile == "default" || info.ephemeral || Self.supportsStores else {
                throw NativePlaybackError("Invalid data partition")
            }
            let partition = partitions[profile] ?? Partition(id: identifier(profile), ephemeral: info.ephemeral)
            guard partition.ephemeral == info.ephemeral else { throw NativePlaybackError("Profile mode mismatch") }
            partitions[profile] = partition
            try partition.manageData(request, completion: completion)
            return
        case "open":
            guard validKey(key), tabs[key] == nil, let info = request.profile,
                  let url = webURL(URL(string: request.url ?? "")), !(profile == "default" && info.ephemeral),
                  profile == "default" || info.ephemeral || Self.supportsStores else {
                throw NativePlaybackError("Invalid web viewport")
            }
            let partition = partitions[profile] ?? Partition(id: identifier(profile), ephemeral: info.ephemeral)
            guard partition.ephemeral == info.ephemeral else { throw NativePlaybackError("Profile mode mismatch") }
            partitions[profile] = partition
            let item = try WebTab(profile: profile, partition: partition, stage: self, url: url, initialization: request.initialization,
                                  sites: request.siteHosts, contentMode: request.contentMode, probe: request.authProbe)
            if let agent = request.userAgent {
                guard request.siteHosts == nil, (1...2048).contains(agent.utf8.count),
                      agent.utf8.allSatisfy({ (32...126).contains($0) }),
                      agent == agent.trimmingCharacters(in: .whitespaces) else {
                    throw NativePlaybackError("Invalid browser User-Agent")
                }
                item.view.customUserAgent = agent
            }
            if #available(iOS 18.4, *) { (partition.extensions as? MMWebExtensions)?.attach(item.view) }
            tabs[key] = item
            item.hide()
            applyFilter(item, url: url)
            item.acceptLanguage = request.acceptLanguage
            item.load(url)
        case "present":
            try present(request.pauseMedia == true ? "" : key, bounds: request.bounds, occluded: request.occluded == true)
        case "exitFullscreen":
            if visible == key { try tab(key).exitFullscreen() }
        case "read":
            completion(.success(try tab(key).snapshot()))
            return
        case "authentication":
            let item = try tab(key)
            guard !item.crashed, item.sites != nil, let probe = item.probe, let url = URL(string: probe.origin),
                  siteOrigin(url) == probe.origin, item.permits(url), let host = url.host?.lowercased(),
                  (1...8).contains(probe.cookieNames.count) else { completion(.success([:])); return }
            let names = Set(probe.cookieNames)
            item.view.configuration.websiteDataStore.httpCookieStore.getAllCookies { [weak item] cookies in
                guard let item, !item.crashed else { completion(.success([:])); return }
                let present = cookies.contains { cookie in
                    let domain = cookie.domain.lowercased()
                    let matches = domain == host || (domain.hasPrefix(".") &&
                        (host == String(domain.dropFirst()) || host.hasSuffix(domain)))
                    return matches && names.contains(cookie.name) && cookie.path == "/" &&
                        (cookie.expiresDate.map { $0 > Date() } ?? true)
                }
                completion(.success(["authenticated": present]))
            }
            return
        case "scriptExchange":
            let item = try tab(key)
            guard let text = request.text, text.utf8.count <= 512 * 1024, !item.crashed else {
                throw NativePlaybackError("Unavailable script channel")
            }
            item.view.evaluateJavaScript(text) { value, _ in
                if let message = value as? String { completion(.success(["message": message])) }
                else { completion(.success([:])) }
            }
            return
        case "certificateDecision":
            try tab(key).resolveCertificate(id: request.id, allow: request.allow == true)
        case "menuClip":
            let item = try tab(key)
            guard let panel, let parent = panel.superview, key == visible, !item.ownsDisplay,
                  item.view.superview === parent else { throw NativePlaybackError("Page changed") }
            if request.clip == nil {
                parent.insertSubview(item.view, aboveSubview: panel)
                item.view.isUserInteractionEnabled = true
            } else {
                item.view.isUserInteractionEnabled = false
                parent.insertSubview(item.view, belowSubview: panel)
            }
        case "pageTool":
            let item = try tab(key)
            let page = item.view
            guard item.sites == nil, visible == key, !item.crashed, !page.isLoading,
                  !page.isHidden, page.url?.absoluteString == request.url else {
                throw NativePlaybackError("Page changed")
            }
            if request.tool == "screenshot" {
                page.takeSnapshot(with: nil) { image, _ in
                    guard let data = image?.pngData(), data.count <= 32 * 1024 * 1024 else {
                        completion(.failure(NativePlaybackError("Screenshot unavailable")))
                        return
                    }
                    completion(.success(["png": data.base64EncodedString()]))
                }
                return
            }
            guard request.tool == "print", UIPrintInteractionController.isPrintingAvailable else {
                throw NativePlaybackError("Printing unavailable")
            }
            let printer = UIPrintInteractionController.shared
            let info = UIPrintInfo(dictionary: nil)
            info.jobName = page.title ?? page.url?.host ?? "MediaManager"
            printer.printInfo = info
            printer.printFormatter = page.viewPrintFormatter()
            let anchor = CGRect(x: page.bounds.midX, y: page.bounds.minY, width: 1, height: 1)
            guard printer.present(from: anchor, in: page, animated: true, completionHandler: nil) else {
                throw NativePlaybackError("Printing unavailable")
            }
        case "navigate":
            guard let url = webURL(URL(string: request.url ?? "")) else { throw NativePlaybackError("Invalid URL") }
            let item = try tab(key)
            guard item.permits(url) else { throw NativePlaybackError("Address outside workspace") }
            item.requested = url
            item.load(url)
        case "back": try tab(key).view.goBack()
        case "forward": try tab(key).view.goForward()
        case "reload": try tab(key).view.reload()
        case "find": try tab(key).find(request.text ?? "", backwards: request.backwards == true)
        case "clearMatches": try tab(key).clearMatches()
        case "stop":
            let item = try tab(key)
            item.cancelCertificate()
            item.view.stopLoading()
        case "close":
            if #available(iOS 18.4, *), let item = tabs[key] {
                (partitions[item.profile]?.extensions as? MMWebExtensions)?.detach(item.view)
            }
            tabs.removeValue(forKey: key)?.close()
            if key == visible { visible = nil }
        case "hibernate", "deleteProfile":
            let deleting = request.operation == "deleteProfile"
            if deleting && profile == "default" { throw NativePlaybackError("Cannot remove the default profile") }
            for (id, tab) in tabs where (tab.profile == profile) == deleting {
                tab.close()
                tabs.removeValue(forKey: id)
                if visible == id { visible = nil }
            }
            if deleting {
                filterExceptions.removeValue(forKey: profile)
                permissions.removeValue(forKey: profile)
                for (id, item) in transfers where item.profile == profile {
                    if item.status == "downloading" { item.download.cancel { _ in } }
                    transfers.removeValue(forKey: id)
                }
                let removed = partitions.removeValue(forKey: profile)
                removed?.invalidate()
                let persistent = removed?.ephemeral != true
                if #available(iOS 17.0, *), persistent {
                    let uuid = identifier(profile)
                    let removeStore = {
                        WKWebsiteDataStore.remove(forIdentifier: uuid) { error in
                            if let error { completion(.failure(error)) } else { completion(.success([:])) }
                        }
                    }
                    if #available(iOS 18.4, *) {
                        MMWebExtensions.erase(uuid) { ok in
                            if ok { removeStore() }
                            else { completion(.failure(NativePlaybackError("Extension removal failed"))) }
                        }
                    } else {
                        removeStore()
                    }
                    return
                }
            } else {
                for (id, partition) in partitions where id != profile && !partition.ephemeral { partition.invalidate() }
                partitions = partitions.filter { $0.key == profile || $0.value.ephemeral }
            }
        case "downloadTarget":
            let item = try tab(key)
            guard visible == key, !item.crashed, !item.view.isLoading, item.sites == nil,
                  let url = webURL(URL(string: request.url ?? "")), let page = webURL(item.view.url),
                  page.absoluteString == request.page, allows(item.profile, page), allows(item.profile, url) else {
                throw NativePlaybackError("Download unavailable for this site")
            }
            item.view.startDownload(using: URLRequest(url: url)) { [weak self, weak item] download in
                guard let self, let item, self.tabs[key] === item else {
                    download.cancel { _ in }
                    completion(.failure(NativePlaybackError("This tab has closed")))
                    return
                }
                self.receive(download, profile: item.profile)
                completion(.success([:]))
            }
            return
        case "readBookRange":
            let file = try finished(profile: profile, id: id)
            guard visible == nil, Self.readable(file.lastPathComponent), file.lastPathComponent == request.fileName,
                  let offset = request.offset, let size = request.expectedBytes, let length = request.length,
                  (1...262144).contains(length), size >= length, offset >= 0, offset <= size - length else {
                throw NativePlaybackError("Invalid book range")
            }
            let handle = try FileHandle(forReadingFrom: file)
            defer { try? handle.close() }
            guard try handle.seekToEnd() == UInt64(size), try fileRevision(file, handle) == request.revision else {
                throw NativePlaybackError("Download changed")
            }
            try handle.seek(toOffset: UInt64(offset))
            guard let data = try handle.read(upToCount: length), data.count == length else {
                throw NativePlaybackError("Incomplete book")
            }
            completion(.success(["data": data.base64EncodedString()]))
            return
        case "downloadFiles":
            guard let ids = request.ids, ids.count <= 128 else { throw NativePlaybackError("Invalid download selection") }
            let items = ids.compactMap { id -> [String: Any]? in
                guard let file = try? finished(profile: profile, id: id), let version = try? fileRevision(file),
                      let values = try? file.resourceValues(forKeys: [.fileSizeKey]), let bytes = values.fileSize else { return nil }
                let name = file.lastPathComponent
                return ["id": id, "fileName": name, "receivedBytes": bytes, "revision": version,
                        "playableInClient": Self.playable(name), "readableInClient": Self.readable(name)]
            }
            completion(.success(["items": items]))
            return
        case "downloads":
            completion(.success(["items": transfers.values.filter { $0.profile == profile }.map { $0.snapshot() }]))
            return
        case "playDownload":
            let file = try finished(profile: profile, id: id)
            guard try fileRevision(file) == request.revision else { throw NativePlaybackError("Download changed") }
            guard Self.playable(file.lastPathComponent) else { throw NativePlaybackError("Unsupported media") }
            try present("", bounds: nil)
            try play(file)
        case "forgetDownload", "deleteDownload":
            if transfers.values.contains(where: { $0.id == id && $0.status == "downloading" }) {
                throw NativePlaybackError("Download still running")
            }
            if request.operation == "deleteDownload" {
                let file = try finished(profile: profile, id: id)
                guard try fileRevision(file) == request.revision else { throw NativePlaybackError("Download changed") }
                try FileManager.default.removeItem(at: file)
            }
            transfers = transfers.filter { $0.value.id != id || $0.value.profile != profile }
        default: throw NativePlaybackError("Unknown web operation")
        }
        completion(.success([:]))
    }

    private func fileRevision(_ file: URL, _ handle: FileHandle? = nil) throws -> String {
        var metadata = stat()
        let result: Int32
        if let handle {
            result = fstat(handle.fileDescriptor, &metadata)
        } else {
            result = file.path.withCString { lstat($0, &metadata) }
        }
        guard result == 0 else { throw NativePlaybackError("Download unavailable") }
        let modified = metadata.st_mtimespec, changed = metadata.st_ctimespec
        let identity = "\(metadata.st_dev):\(metadata.st_ino):\(metadata.st_size):\(modified.tv_sec):\(modified.tv_nsec)"
            + ":\(changed.tv_sec):\(changed.tv_nsec):\(file.lastPathComponent)"
        return SHA256.hash(data: Data(identity.utf8)).map { String(format: "%02x", $0) }.joined()
    }

    private func directory(profile: String, id: String) throws -> URL {
        guard validKey(id) else { throw NativePlaybackError("Invalid file handle") }
        let base = try FileManager.default.url(for: .documentDirectory, in: .userDomainMask, appropriateFor: nil, create: true)
        return base.appendingPathComponent("Downloads").appendingPathComponent(identifier(profile).uuidString).appendingPathComponent(id)
    }

    private func finished(profile: String, id: String) throws -> URL {
        let dir = try directory(profile: profile, id: id)
        guard try dir.resourceValues(forKeys: [.isSymbolicLinkKey]).isSymbolicLink != true else {
            throw NativePlaybackError("Invalid download directory")
        }
        let entries = try FileManager.default.contentsOfDirectory(at: dir, includingPropertiesForKeys: [.isRegularFileKey, .isSymbolicLinkKey])
        guard entries.count == 1, let file = entries.first, file.lastPathComponent != "incoming.part",
              try file.resourceValues(forKeys: [.isRegularFileKey]).isRegularFile == true,
              try file.resourceValues(forKeys: [.isSymbolicLinkKey]).isSymbolicLink != true else {
            throw NativePlaybackError("No matching completed transfer")
        }
        return file
    }

    nonisolated private static func readable(_ name: String) -> Bool {
        ["epub","pdf","cbz","cbr","cb7","cbt"].contains((name as NSString).pathExtension.lowercased())
    }

    nonisolated private static func playable(_ name: String) -> Bool {
        let ext = (name as NSString).pathExtension.lowercased()
        return ["mp4","mkv","mov","m4v","webm","avi","ts","m2ts","mpeg","mpg","flv","mp3","aac","flac","m4a","ogg","oga","opus","wav","aiff","alac","wma"].contains(ext)
    }

    fileprivate func receive(_ download: WKDownload, profile: String) {
        transfers[ObjectIdentifier(download)] = Transfer(download, profile: profile)
        download.delegate = self
    }

    func download(_ download: WKDownload, decideDestinationUsing response: URLResponse, suggestedFilename: String,
                  completionHandler: @escaping (URL?) -> Void) {
        guard let item = transfers[ObjectIdentifier(download)], let url = downloadURL(response.url), allows(item.profile, url),
              let dir = try? directory(profile: item.profile, id: item.id) else { completionHandler(nil); return }
        var original = URLComponents(url: url, resolvingAgainstBaseURL: false)
        original?.query = nil
        original?.fragment = nil
        item.url = original?.string ?? ""
        item.mime = response.mimeType ?? ""
        let name = (suggestedFilename as NSString).lastPathComponent.trimmingCharacters(in: .init(charactersIn: ". "))
        item.name = name.isEmpty || name.lowercased() == "incoming.part" || name.utf8.count > 240 ? "download" : name
        do {
            try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
            item.destination = dir.appendingPathComponent("incoming.part")
            completionHandler(item.destination)
        } catch { item.status = "failed"; completionHandler(nil) }
    }

    func downloadDidFinish(_ download: WKDownload) {
        guard let item = transfers[ObjectIdentifier(download)], let temp = item.destination else { return }
        do {
            item.finalBytes = Int64(try temp.resourceValues(forKeys: [.fileSizeKey]).fileSize ?? 0)
            try FileManager.default.moveItem(at: temp, to: temp.deletingLastPathComponent().appendingPathComponent(item.name))
            item.status = "completed"
        } catch { item.status = "failed" }
    }

    func download(_ download: WKDownload, didFailWithError error: Error, resumeData: Data?) {
        transfers[ObjectIdentifier(download)]?.status = "failed"
    }
}
