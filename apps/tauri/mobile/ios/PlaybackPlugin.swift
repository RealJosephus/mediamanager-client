import Tauri
import UIKit
import Network
import WebKit

private struct PauseArgs: Decodable { let paused: Bool }
private struct PictureArgs: Decodable { let revision: UInt64; let exit: Bool; let live: Bool }
private struct ChooseFileArgs: Decodable { let audioOnly: Bool? }
private struct FingerprintArgs: Decodable { let revision: UInt64 }
private struct TrackArgs: Decodable { let revision: UInt64; let subtitle: Bool; let id: UInt32 }
private struct RenditionArgs: Decodable { let revision: UInt64; let id: UInt32 }
private struct SeekArgs: Decodable { let seconds: Double }
private struct FullscreenArgs: Decodable { let enabled: Bool }
private struct ViewportArgs: Decodable {
    struct Bounds: Decodable { let x, y, width, height: Int }
    let bounds: Bounds?
}
private struct NavigationArgs: Decodable { let enabled: Bool; let light: Bool; let hidden: Bool; let rtl: Bool
    let edgeLocked: Bool?
    let orientation: String?
    let brightness: Int?
}
private struct NetworkMediaArgs: Decodable {
    let url: String
    let title: String
    let seconds: Double
    let paused: Bool
    let protectedContent: Bool?
    let mediaReferrer: String?
    let sourcePluginId: String?
    let localRecovery: String?
    let expiresAtMs: UInt64?
}
private struct MaskArgs: Decodable { let revision: UInt64; let update: String }
private struct PlaybackRequestArgs: Decodable { let revision: UInt64; let request: String }
private struct ShaderArgs: Decodable { let revision: UInt64; let selection: String }
private struct LevelArgs: Decodable { let revision: UInt64; let key: String; let value: Double }
private struct TrackDelayArgs: Decodable { let revision: UInt64; let subtitle: Bool; let milliseconds: Double }
private struct MusicArgs: Decodable { let revision: UInt64; let url: String; let gainDb: Double; let sourcePluginId: String? }
private struct LibraryAudioArgs: Decodable { let revision: UInt64; let url: String }
private struct RemoteSubtitleArgs: Decodable { let revision: UInt64; let source: String; let title: String; let language: String }

final class PlaybackPlugin: Plugin {
    private let qualityMonitor: NWPathMonitor = {
        let monitor = NWPathMonitor()
        monitor.pathUpdateHandler = { _ in }
        monitor.start(queue: .main)
        return monitor
    }()

    deinit { qualityMonitor.cancel() }

    private func networkClass() -> String {
        let path = qualityMonitor.currentPath
        guard path.status == .satisfied else { return "unknown" }
        if path.isConstrained || path.isExpensive || path.usesInterfaceType(.cellular) { return "metered" }
        return "standard"
    }

    @MainActor private weak var web: WKWebView?
    @MainActor private var originalWebAppearance: (opaque: Bool, webBg: UIColor?, scrollBg: UIColor?)?
    @MainActor private var surface: PlaybackVideoSurface?
    @MainActor private var inlineFrame: CGRect?
    @MainActor private var session: NativePlaybackSession?
    @MainActor private var webStage: WebStage?
    @MainActor private var backGesture: UIScreenEdgePanGestureRecognizer?
    @MainActor private var savedInterfaceStyle: UIUserInterfaceStyle?
    @MainActor private weak var adjustedScreen: UIScreen?
    @MainActor private var previousBrightness: CGFloat?
    @MainActor private var appliedBrightness: CGFloat?

    override func load(webview: WKWebView) {
        DispatchQueue.main.async {
            if self.web !== webview {
                self.releaseSurface()
                self.originalWebAppearance = (webview.isOpaque, webview.backgroundColor, webview.scrollView.backgroundColor)
            }
            self.web = webview
            webview.allowsBackForwardNavigationGestures = false
            webview.isOpaque = false
            webview.backgroundColor = .clear
            webview.scrollView.backgroundColor = .clear
            NotificationCenter.default.removeObserver(self, name: UIScene.didDisconnectNotification, object: nil)
            NotificationCenter.default.addObserver(self, selector: #selector(self.sceneDisconnected(_:)),
                                                   name: UIScene.didDisconnectNotification, object: nil)
            NotificationCenter.default.removeObserver(self, name: UIScene.willDeactivateNotification, object: nil)
            NotificationCenter.default.addObserver(self, selector: #selector(self.sceneDeactivating(_:)),
                                                   name: UIScene.willDeactivateNotification, object: nil)
        }
    }

    @MainActor @objc private func sceneDisconnected(_ notification: Notification) {
        guard let scene = notification.object as? UIWindowScene else { return }
        if web?.window == nil || web?.window?.windowScene === scene { releaseSurface() }
    }

    @MainActor @objc private func sceneDeactivating(_ notification: Notification) {
        guard let scene = notification.object as? UIWindowScene, scene === web?.window?.windowScene else { return }
        restoreBrightness()
    }

    @MainActor private func restoreBrightness() {
        if let screen = adjustedScreen, let previous = previousBrightness, let applied = appliedBrightness,
           abs(screen.brightness - applied) < 0.01 {
            screen.brightness = previous
        }
        adjustedScreen = nil
        previousBrightness = nil
        appliedBrightness = nil
    }

    @MainActor private func playerBrightness(_ percent: Int?) -> Int? {
        guard let scene = web?.window?.windowScene, scene.activationState == .foregroundActive else {
            restoreBrightness()
            return nil
        }
        let screen = scene.screen
        if adjustedScreen !== screen || percent == nil { restoreBrightness() }
        if let value = percent, (0...100).contains(value) {
            if previousBrightness == nil { previousBrightness = screen.brightness }
            adjustedScreen = screen
            screen.brightness = CGFloat(value) / 100
            appliedBrightness = screen.brightness
        }
        return Int((screen.brightness * 100).rounded())
    }

    @MainActor private var previousOrientation: UIInterfaceOrientationMask?
    @MainActor private var requestedOrientation: UIInterfaceOrientationMask?

    @MainActor private func updateOrientation(_ value: String?) {
        guard #available(iOS 16.0, *), UIDevice.current.userInterfaceIdiom == .phone,
              let scene = web?.window?.windowScene, scene.session.role == .windowApplication,
              scene.activationState == .foregroundActive else { return }
        let target: UIInterfaceOrientationMask
        if let value, value == "landscape" || value == "portrait" {
            #if compiler(>=6.2)
            if #available(iOS 26.0, *), scene.effectiveGeometry.isInterfaceOrientationLocked { return }
            #endif
            target = value == "landscape" ? .landscape : .portrait
            if requestedOrientation == target { return }
            if previousOrientation == nil {
                switch scene.interfaceOrientation {
                case .landscapeLeft: previousOrientation = .landscapeLeft
                case .landscapeRight: previousOrientation = .landscapeRight
                case .portraitUpsideDown: previousOrientation = .portraitUpsideDown
                case .portrait: previousOrientation = .portrait
                default: return
                }
            }
            requestedOrientation = target
        } else {
            guard let restore = previousOrientation else { return }
            previousOrientation = nil
            requestedOrientation = nil
            target = restore
        }
        // UIKit arbitrates the request against the current scene and supported orientations.
        scene.requestGeometryUpdate(.iOS(interfaceOrientations: target)) { _ in }
    }

    @MainActor private func releaseSurface() {
        restoreBrightness()
        updateOrientation(nil)
        previousOrientation = nil
        requestedOrientation = nil
        if let gesture = backGesture { gesture.view?.removeGestureRecognizer(gesture) }
        backGesture = nil
        if let host = web?.window?.rootViewController, let style = savedInterfaceStyle {
            host.overrideUserInterfaceStyle = style
            host.setNeedsStatusBarAppearanceUpdate()
        }
        savedInterfaceStyle = nil
        webStage?.shutdown()
        webStage = nil
        session?.close()
        session = nil
        surface?.detach()
        surface = nil
        inlineFrame = nil
        if let web, let saved = originalWebAppearance {
            web.isOpaque = saved.opaque
            web.backgroundColor = saved.webBg
            web.scrollView.backgroundColor = saved.scrollBg
            originalWebAppearance = nil
        }
    }

    @MainActor private func playback() throws -> NativePlaybackSession {
        if let session { return session }
        guard let web, let surface = PlaybackVideoSurface(below: web) else {
            throw NativePlaybackError("The iOS video surface is unavailable")
        }
        web.superview?.backgroundColor = .black
        surface.isHidden = true
        surface.setViewport(inlineFrame)
        self.surface = surface
        let session = NativePlaybackSession(surface: surface)
        self.session = session
        return session
    }

    private func withPlayback(_ invoke: Invoke, _ action: @escaping @MainActor (NativePlaybackSession) throws -> [String: Any]?) {
        DispatchQueue.main.async {
            do {
                if let result = try action(self.playback()) { invoke.resolve(JsonValue.dictionary(result)) }
                else { invoke.resolve() }
            } catch { invoke.reject(error.localizedDescription) }
        }
    }

    @objc func chooseFile(_ invoke: Invoke) {
        DispatchQueue.main.async {
            guard let host = invoke.presentingViewController() else { invoke.reject("The document picker has no active window"); return }
            do {
                let selection = try invoke.parseArgs(ChooseFileArgs.self)
                try self.playback().chooseFile(from: host, audioOnly: selection.audioOnly ?? false) { result in
                    switch result {
                    case .success: invoke.resolve()
                    case .failure(let error): invoke.reject(error.localizedDescription)
                    }
                }
            } catch { invoke.reject(error.localizedDescription) }
        }
    }

    @objc func qualityNetwork(_ invoke: Invoke) {
        invoke.resolve(JsonValue.dictionary(["network": networkClass()]))
    }

    @objc func webEngine(_ invoke: Invoke) {
        DispatchQueue.main.async {
            do {
                let request = try invoke.parseArgs(WebStageRequest.self)
                if request.operation == "capabilities" {
                    invoke.resolve(JsonValue.dictionary(WebStage.capabilities))
                    return
                }
                if request.operation == "begin" {
                    guard let panel = self.web, let scope = request.scope, !scope.isEmpty, scope.utf8.count <= 512 else {
                        throw NativePlaybackError("Missing web stage owner")
                    }
                    self.webStage?.shutdown()
                    self.webStage = WebStage(panel: panel, scope: scope)
                    invoke.resolve()
                    return
                }
                if request.operation == "shutdown" {
                    self.webStage?.shutdown()
                    self.webStage = nil
                    invoke.resolve()
                    return
                }
                guard let stage = self.webStage else { throw NativePlaybackError("Web stage closed") }
                try stage.handle(request, play: { url in
                    try self.playback().open(url)
                }) { result in
                    switch result {
                    case .success(let data): invoke.resolve(JsonValue.dictionary(data))
                    case .failure(let error): invoke.reject(error.localizedDescription)
                    }
                }
            } catch { invoke.reject(error.localizedDescription) }
        }
    }

    @objc func status(_ invoke: Invoke) {
        withPlayback(invoke) { player in
            var status = try player.snapshot()
            status["keepControlsVisible"] = UIAccessibility.isVoiceOverRunning || UIAccessibility.isSwitchControlRunning
            return status
        }
    }
    @objc func openNetwork(_ invoke: Invoke) {
        withPlayback(invoke) { player in
            let args = try invoke.parseArgs(NetworkMediaArgs.self)
            try player.openNetwork(args.url, title: args.title, seconds: args.seconds, paused: args.paused,
                                   protectedContent: args.protectedContent ?? false, referrer: args.mediaReferrer ?? "",
                                   sourcePluginId: args.sourcePluginId ?? "", localRecovery: args.localRecovery ?? "",
                                   expiresAtMs: args.expiresAtMs)
            return nil
        }
    }
    @objc func statistics(_ invoke: Invoke) { withPlayback(invoke) { try $0.snapshot(statistics: true) } }
    @objc func tracks(_ invoke: Invoke) { withPlayback(invoke) { try $0.tracks() } }
    @objc func fingerprint(_ invoke: Invoke) {
        DispatchQueue.main.async {
            do {
                let args = try invoke.parseArgs(FingerprintArgs.self)
                try self.playback().fingerprint(revision: args.revision) { result in
                    switch result {
                    case .success(let value): invoke.resolve(JsonValue.dictionary(value))
                    case .failure(let error): invoke.reject(error.localizedDescription)
                    }
                }
            } catch { invoke.reject(error.localizedDescription) }
        }
    }
    @objc func selectRendition(_ invoke: Invoke) {
        withPlayback(invoke) { player in
            let args = try invoke.parseArgs(RenditionArgs.self)
            try player.selectRendition(revision: args.revision, id: args.id)
            return nil
        }
    }
    @objc func selectTrack(_ invoke: Invoke) {
        withPlayback(invoke) { player in
            let args = try invoke.parseArgs(TrackArgs.self)
            try player.selectTrack(revision: args.revision, subtitle: args.subtitle, id: args.id)
            return nil
        }
    }
    @objc func updateForegroundMask(_ invoke: Invoke) {
        withPlayback(invoke) { player in
            let args = try invoke.parseArgs(MaskArgs.self)
            try player.updateForegroundMask(revision: args.revision, update: args.update)
            return nil
        }
    }
    @objc func playbackFilter(_ invoke: Invoke) {
        withPlayback(invoke) { player in
            let args = try invoke.parseArgs(PlaybackRequestArgs.self)
            return ["value": try player.playbackFilter(revision: args.revision, request: args.request)]
        }
    }
    @objc func timelinePreview(_ invoke: Invoke) {
        withPlayback(invoke) { player in
            let args = try invoke.parseArgs(PlaybackRequestArgs.self)
            return ["value": player.timelinePreview(revision: args.revision, request: args.request)]
        }
    }
    @objc func setVideoShaders(_ invoke: Invoke) {
        withPlayback(invoke) { player in
            let args = try invoke.parseArgs(ShaderArgs.self)
            try player.setVideoShaders(revision: args.revision, selection: args.selection)
            return nil
        }
    }
    @objc func playbackLevel(_ invoke: Invoke) {
        withPlayback(invoke) { player in
            let args = try invoke.parseArgs(LevelArgs.self)
            try player.setPlaybackLevel(revision: args.revision, key: args.key, value: args.value)
            return nil
        }
    }
    @objc func trackDelay(_ invoke: Invoke) {
        withPlayback(invoke) { player in
            let args = try invoke.parseArgs(TrackDelayArgs.self)
            try player.setTrackDelay(revision: args.revision, subtitle: args.subtitle, milliseconds: args.milliseconds)
            return nil
        }
    }
    @objc func selectLibraryVideo(_ invoke: Invoke) {
        withPlayback(invoke) { player in
            let args = try invoke.parseArgs(LibraryAudioArgs.self)
            try player.selectLibraryVideo(revision: args.revision, url: args.url)
            return nil
        }
    }

    @objc func queueMusic(_ invoke: Invoke) {
        withPlayback(invoke) { player in
            let args = try invoke.parseArgs(MusicArgs.self)
            try player.queueMusic(revision: args.revision, url: args.url, gainDb: args.gainDb, sourcePluginId: args.sourcePluginId ?? "")
            return nil
        }
    }
    @objc func loadLibraryAudio(_ invoke: Invoke) {
        withPlayback(invoke) { player in
            let args = try invoke.parseArgs(LibraryAudioArgs.self)
            return ["value": try player.loadLibraryAudio(revision: args.revision, url: args.url)]
        }
    }
    @objc func subtitleControl(_ invoke: Invoke) {
        withPlayback(invoke) { player in
            let args = try invoke.parseArgs(PlaybackRequestArgs.self)
            return ["id": try player.subtitleControl(revision: args.revision, request: args.request)]
        }
    }
    @objc func loadRemoteSubtitle(_ invoke: Invoke) {
        withPlayback(invoke) { player in
            let args = try invoke.parseArgs(RemoteSubtitleArgs.self)
            let id = try player.loadRemoteSubtitle(revision: args.revision, source: args.source, title: args.title, language: args.language)
            return ["id": id]
        }
    }
    @objc func setPaused(_ invoke: Invoke) {
        withPlayback(invoke) { try $0.setPaused(invoke.parseArgs(PauseArgs.self).paused); return nil }
    }
    @objc func seek(_ invoke: Invoke) {
        withPlayback(invoke) { try $0.seek(invoke.parseArgs(SeekArgs.self).seconds); return nil }
    }
    @objc func stop(_ invoke: Invoke) { withPlayback(invoke) { $0.stop(); return nil } }

    @objc func pictureInPicture(_ invoke: Invoke) {
        DispatchQueue.main.async {
            do {
                let args = try invoke.parseArgs(PictureArgs.self)
                try self.playback().pictureInPicture(revision: args.revision, exit: args.exit, live: args.live) { result in
                    switch result {
                    case .success: invoke.resolve()
                    case .failure(let error): invoke.reject(error.localizedDescription)
                    }
                }
            } catch { invoke.reject(error.localizedDescription) }
        }
    }

    @MainActor @objc private func edgeBack(_ gesture: UIScreenEdgePanGestureRecognizer) {
        guard gesture.state == .ended, let view = gesture.view, let web,
              web.window?.rootViewController?.presentedViewController == nil else { return }
        let sign: CGFloat = gesture.edges == .right ? -1 : 1
        let distance = gesture.translation(in: view).x * sign
        let velocity = gesture.velocity(in: view).x * sign
        guard velocity > -100, distance >= min(100, view.bounds.width * 0.25) || (distance > 24 && velocity > 450) else { return }
        web.evaluateJavaScript("window.dispatchEvent(new Event('host-back'))", completionHandler: nil)
    }

    @MainActor private func setBarsHidden(_ enabled: Bool, host: UIViewController) throws {
        // Tao's iOS window controller implements these setters and updates UIKit's preferences.
        let selectors = ["setPrefersStatusBarHidden:", "setPrefersHomeIndicatorAutoHidden:"].map(NSSelectorFromString)
        guard selectors.allSatisfy({ host.responds(to: $0) }) else { throw NativePlaybackError("System fullscreen is unavailable") }
        typealias Setter = @convention(c) (AnyObject, Selector, Bool) -> Void
        for selector in selectors { unsafeBitCast(host.method(for: selector), to: Setter.self)(host, selector, enabled) }
    }

    @objc func playbackViewport(_ invoke: Invoke) {
        DispatchQueue.main.async {
            do {
                let args = try invoke.parseArgs(ViewportArgs.self)
                guard let web = self.web else { throw NativePlaybackError("No active playback window") }
                let scale = web.window?.screen.scale ?? web.traitCollection.displayScale
                self.inlineFrame = args.bounds.map { rect in
                    CGRect(x: CGFloat(rect.x) / scale, y: CGFloat(rect.y) / scale,
                           width: CGFloat(rect.width) / scale, height: CGFloat(rect.height) / scale)
                }
                self.surface?.setViewport(self.inlineFrame)
                invoke.resolve()
            } catch { invoke.reject(error.localizedDescription) }
        }
    }

    @objc func hostNavigation(_ invoke: Invoke) {
        DispatchQueue.main.async {
            do {
                let args = try invoke.parseArgs(NavigationArgs.self)
                guard let web = self.web, let parent = web.superview, let host = web.window?.rootViewController else {
                    throw NativePlaybackError("No active playback window")
                }
                let gesture = self.backGesture ?? UIScreenEdgePanGestureRecognizer(target: self, action: #selector(self.edgeBack(_:)))
                gesture.edges = args.rtl ? .right : .left
                gesture.isEnabled = args.enabled && args.edgeLocked != true
                if gesture.view !== parent { parent.addGestureRecognizer(gesture) }
                self.backGesture = gesture
                if self.savedInterfaceStyle == nil { self.savedInterfaceStyle = host.overrideUserInterfaceStyle }
                // The window controller inherits UIKit's adaptive status bar style.
                host.overrideUserInterfaceStyle = args.light ? .light : .dark
                host.setNeedsStatusBarAppearanceUpdate()
                self.updateOrientation(args.hidden ? args.orientation : nil)
                try self.setBarsHidden(args.hidden, host: host)
                if let level = self.playerBrightness(args.brightness) {
                    invoke.resolve(JsonValue.dictionary(["brightness": level]))
                } else { invoke.resolve() }
            } catch { invoke.reject(error.localizedDescription) }
        }
    }

    @objc func fullscreen(_ invoke: Invoke) {
        DispatchQueue.main.async {
            do {
                let enabled = try invoke.parseArgs(FullscreenArgs.self).enabled
                guard let host = self.web?.window?.rootViewController else { throw NativePlaybackError("No active playback window") }
                if !enabled { self.updateOrientation(nil) }
                try self.setBarsHidden(enabled, host: host)
                invoke.resolve()
            } catch { invoke.reject(error.localizedDescription) }
        }
    }
}

@_cdecl("init_plugin_mediamanager_playback")
public func initializePlaybackPlugin() -> Plugin { PlaybackPlugin() }
