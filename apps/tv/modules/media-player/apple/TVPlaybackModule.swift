import AVKit
import ExpoModulesCore
import Metal
import PlaybackBridge
import UIKit
import Network

private func playbackError(_ message: String) -> NSError {
    NSError(domain: "TVPlayback", code: 1, userInfo: [NSLocalizedDescriptionKey: message])
}

private final class MetalPicture: UIView {
    override class var layerClass: AnyClass { CAMetalLayer.self }
    var metal: CAMetalLayer { layer as! CAMetalLayer }
}

final class TVPlaybackView: ExpoView {
    let onSurfaceAttached = EventDispatcher()
    let onPictureInPictureChange = EventDispatcher()
    private let picture = MetalPicture()
    private var pip: TVPictureInPicture?
    private var endedPicture: (time: Double, duration: Double?)?
    private var pendingMetal = false
    private var player: OpaquePointer?
    private let deadline = PlaybackDeadline()
    private var releasedClock: [String: Any]?
    private var authorizedPlayer: OpaquePointer? { deadline.check() ? player : nil }
    private var source: String?
    private var networkSource = false
    private var protectedSource = false
    private var mediaReferrer = ""
    private var sourcePluginId = ""
    private var localRecovery = ""
    private var queuedMusic: (from: UInt64, url: String, pluginId: String)?
    private var resumedMusicFrom: UInt64?
    private var attempted = false
    private var failure: String?
    private var backgrounded = false
    private var keepingAwake = false
    // Reopen at the requested seek target after losing Metal. Until a new
    // frame settles, reporting and AVKit still own the previous sample.
    private var resumePosition = 0.0
    private var confirmedPosition = 0.0
    private var resumePaused = false
    private var observers: [NSObjectProtocol] = []

    required init(appContext: AppContext? = nil) {
        super.init(appContext: appContext)
        picture.isUserInteractionEnabled = false
        picture.metal.device = MTLCreateSystemDefaultDevice()
        addSubview(picture)
        let center = NotificationCenter.default
        observers.append(center.addObserver(forName: UIApplication.willResignActiveNotification, object: nil, queue: .main) { [weak self] _ in
            self?.handleWillResignActive()
        })
        observers.append(center.addObserver(forName: UIApplication.didEnterBackgroundNotification, object: nil, queue: .main) { [weak self] _ in
            self?.handleDidEnterBackground()
        })
        observers.append(center.addObserver(forName: UIApplication.didBecomeActiveNotification, object: nil, queue: .main) { [weak self] _ in
            self?.handleDidBecomeActive()
        })
    }

    deinit {
        observers.forEach(NotificationCenter.default.removeObserver)
        if keepingAwake {
            DispatchQueue.main.async { UIApplication.shared.isIdleTimerDisabled = false }
        }
        if let player { mm_ios_player_destroy(player) }
        if let pip { DispatchQueue.main.async { pip.disconnect() } }
    }

    private func updateIdleTimer(playing: Bool) {
        guard keepingAwake != playing else { return }
        keepingAwake = playing
        DispatchQueue.main.async {
            UIApplication.shared.isIdleTimerDisabled = playing
        }
    }

    private func handleWillResignActive() {
        updateIdleTimer(playing: false)
        guard pip == nil else { return }
        resumePaused = true
        if let player {
            _ = mm_ios_player_set_paused(player, true)
        }
    }

    private func handleDidEnterBackground() {
        backgrounded = true
        updateIdleTimer(playing: false)
        guard pip == nil, let current = player else { return }
        // The last snapshot may both report a gapless transition and advance
        // the clock. A decoder error can also release the handle here.
        releasedClock = try? snapshot(current, statistics: false)
        resumePaused = true
        // Destroy the Metal player while backgrounded so no GPU work is submitted from the background on tvOS.
        destroyDecoder()
        attempted = false
    }

    private func handleDidBecomeActive() {
        backgrounded = false
        guard deadline.check() else { return }
        if let pip, pendingMetal { finishPicture(pip) }
        guard source != nil, window != nil, player == nil, failure == nil else { return }
        attempted = false
        setNeedsLayout()
        openIfReady()
    }

    override func layoutSubviews() {
        super.layoutSubviews()
        guard let screen = window?.screen, !bounds.isEmpty else { return }
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        picture.frame = bounds
        pip?.layer.frame = picture.bounds
        picture.metal.contentsScale = screen.scale
        let size = CGSize(width: (bounds.width * screen.scale).rounded(), height: (bounds.height * screen.scale).rounded())
        if picture.metal.drawableSize != size { picture.metal.drawableSize = size }
        CATransaction.commit()
        openIfReady()
    }

    override func didMoveToWindow() {
        super.didMoveToWindow()
        if window == nil {
            // Expo can detach and reattach the same view. The surviving URL
            // must keep its cutoff even while no decoder is attached.
            if networkSource, deadline.value != nil || releasedClock != nil {
                if let player { releasedClock = try? snapshot(player, statistics: false) }
                updateIdleTimer(playing: false)
                destroyDecoder()
                attempted = false
            } else { releasePlayer() }
        } else {
            setNeedsLayout()
            onSurfaceAttached([:])
        }
    }

    func setSource(_ value: String?) {
        if value == source && failure == nil { return }
        releasePlayer()
        source = value
        networkSource = false
        protectedSource = false
        mediaReferrer = ""
        sourcePluginId = ""
        localRecovery = ""
        resumePosition = 0.0
        confirmedPosition = 0.0
        resumePaused = false
        setNeedsLayout()
    }

    func openNetwork(_ address: String, position: Double, paused: Bool, protectedContent: Bool, options: [String: String]) throws {
        guard let url = URL(string: address), let scheme = url.scheme?.lowercased(),
              ["http", "https"].contains(scheme), url.host != nil, url.user == nil, url.password == nil, url.fragment == nil,
              position.isFinite, position >= 0 else { throw playbackError("Invalid network video address or position") }
        try deadline.replace(options["expiresAtMs"], expired: { [weak self] in self?.expireNetwork() })
        releasePlayer(clearDeadline: false)
        source = url.absoluteString
        networkSource = true
        protectedSource = protectedContent
        mediaReferrer = options["referrer"] ?? ""
        sourcePluginId = options["sourcePluginId"] ?? ""
        localRecovery = options["localRecovery"] ?? ""
        resumePosition = position
        confirmedPosition = position
        resumePaused = paused
        setNeedsLayout()
        if window != nil { openIfReady() }
        if let failure { throw playbackError(failure) }
    }

    private func destroyDecoder() {
        queuedMusic = nil
        let current = player
        player = nil
        if let current { mm_ios_player_destroy(current) }
        pip?.disconnect()
        pip = nil
        pendingMetal = false
    }

    private func releasePlayer(clearDeadline: Bool = true) {
        if clearDeadline { deadline.clear() }
        releasedClock = nil
        updateIdleTimer(playing: false)
        destroyDecoder()
        endedPicture = nil
        resumedMusicFrom = nil
        failure = nil
        attempted = false
    }

    private func expireNetwork() {
        // A sleeping TV may no longer own a Metal decoder. Keep its last
        // actual revision, and discard the URL before any foreground work.
        var state = player.flatMap { try? snapshot($0, statistics: false) } ?? releasedClock
            ?? ["time": confirmedPosition, "timeAvailable": false, "duration": 0.0, "paused": true, "ended": false]
        source = nil
        if let pip {
            resumePaused = true
            pictureChange(pip, active: false, closed: false, ended: state["ended"] as? Bool == true)
        }
        destroyDecoder()
        updateIdleTimer(playing: false)
        state["error"] = "expired"
        state["subtitleRows"] = 0
        releasedClock = state
    }

    private func canPresentPicture(_ player: OpaquePointer, state: [String: Any]) -> Bool {
        !protectedSource && state["ended"] as? Bool != true && (state["trackRevision"] as? Int ?? 0) > 0
            && AVPictureInPictureController.isPictureInPictureSupported() && mm_ios_player_can_output_samples(player)
    }

    func pictureInPicture(revision: Int, exit: Bool, live: Bool, expiresAtMs: Double, promise: Promise) {
        guard let player = authorizedPlayer, !backgrounded, window != nil, UIApplication.shared.applicationState == .active,
              expiresAtMs == Double(deadline.value ?? 0),
              let state = try? snapshot(player, statistics: false), state["trackRevision"] as? Int == revision
        else { promise.reject("ERR_TV_PIP", "The movie is no longer available"); return }
        if exit {
            guard let pip, pip.revision == revision else {
                promise.reject("ERR_TV_PIP", "The selected picture is no longer active")
                return
            }
            pip.stop(promise)
            return
        }
        guard pip == nil, canPresentPicture(player, state: state) else {
            promise.reject("ERR_TV_PIP", "Picture in Picture is unavailable for this movie")
            return
        }
        let session = TVPictureInPicture(view: self, revision: revision, live: live, state: state, promise: promise)
        pip = session
        if !session.start(on: player, in: picture) {
            pip = nil
            session.disconnect()
        }
    }

    private func pictureChange(_ session: TVPictureInPicture, active: Bool, closed: Bool, ended: Bool = false) {
        onPictureInPictureChange(["revision": session.revision, "active": active, "closed": closed,
                                  "time": confirmedPosition, "paused": closed || resumePaused, "ended": ended])
    }

    func refreshPicture(_ session: TVPictureInPicture) -> Bool {
        guard session === pip, !pendingMetal, let player = authorizedPlayer else { return false }
        guard let state = try? snapshot(player, statistics: false) else {
            finishPicture(session, close: true)
            return false
        }
        if state["trackRevision"] as? Int != session.revision || state["ended"] as? Bool == true {
            finishPicture(session, last: state)
            return false
        }
        resumePaused = state["paused"] as? Bool != false
        session.update(state)
        if session.started && (backgrounded || UIApplication.shared.applicationState != .active) {
            pictureChange(session, active: true, closed: false)
        }
        return session === pip
    }

    func setPicturePaused(_ paused: Bool, session: TVPictureInPicture) {
        guard refreshPicture(session), let player, mm_ios_player_set_paused(player, paused) else { return }
        resumePaused = paused
        updateIdleTimer(playing: !paused && !backgrounded)
    }

    func finishPicture(_ session: TVPictureInPicture, close requested: Bool = false, last: [String: Any]? = nil) {
        guard session === pip, let player = authorizedPlayer else { return }
        // A system dismissal can beat the next playback tick. Read EOF
        // before restoring Metal, which rebuilds mpv's video chain.
        let state = last ?? (try? snapshot(player, statistics: false))
        guard session === pip else { return }
        let inactive = backgrounded || UIApplication.shared.applicationState != .active
        let changed = (state?["trackRevision"] as? Int).map { $0 > 0 && $0 != session.revision } ?? false
        let ended = !changed && state?["ended"] as? Bool == true
        let close = !changed && (requested || ended && inactive)
        if !changed, let state {
            resumePaused = ended || state["paused"] as? Bool != false
            if ended {
                let duration = state["duration"] as? Double
                // The network session owner distinguishes an archived movie
                // from the temporary end of a growing recording.
                if !networkSource, let duration, duration > 0 { confirmedPosition = duration }
                resumePosition = confirmedPosition
                endedPicture = (confirmedPosition, duration)
                _ = mm_ios_player_set_paused(player, true)
            }
        }
        if !close, inactive, session.started {
            // AVKit may finish restoring the window before didBecomeActive.
            // Keep the sample renderer until Metal submissions are safe again.
            pendingMetal = true
            return
        }
        pendingMetal = false
        pip = nil
        let restored = !close && !inactive && mm_ios_player_set_sample_output(player, nil)
        if close {
            source = nil
            releasePlayer()
        } else if !restored {
            if inactive { resumePaused = true }
            destroyDecoder()
            attempted = false
            if !inactive { openIfReady() }
        }
        session.disconnect(restored: restored)
        pictureChange(session, active: false, closed: close, ended: ended)
    }

    private func openIfReady() {
        guard deadline.check(), let source, !attempted, !backgrounded, UIApplication.shared.applicationState != .background else { return }
        attempted = true
        let input: String
        if networkSource { input = source }
        else {
            let files = FileManager.default
            guard let url = URL(string: source), url.isFileURL,
                  let cache = files.urls(for: .cachesDirectory, in: .userDomainMask).first else {
                failure = "Select a cached video"
                return
            }
            let file = url.resolvingSymlinksInPath().standardizedFileURL
            let root = cache.resolvingSymlinksInPath().standardizedFileURL
            let parent = file.deletingLastPathComponent()
            let offline = parent.deletingLastPathComponent().path == root.appendingPathComponent("mediamanager-offline").path
                && parent.lastPathComponent.range(of: "^s-[A-Za-z0-9_-]{1,128}$", options: .regularExpression) != nil
                && file.lastPathComponent.range(of: "^[a-f0-9]{32}[.]media$", options: .regularExpression) != nil
            guard parent.path == root.appendingPathComponent("mediamanager-videos").path || offline,
                  (try? file.resourceValues(forKeys: [.isRegularFileKey]).isRegularFile) == true, files.isReadableFile(atPath: file.path) else {
                failure = "The cached video is unavailable"
                return
            }
            input = file.path
        }
        #if targetEnvironment(simulator)
        let allowSoftware = true
        #else
        let allowSoftware = false
        #endif
        guard picture.metal.device != nil,
              let handle = mm_ios_player_create(Unmanaged.passUnretained(picture.metal).toOpaque(), allowSoftware) else {
            failure = "Cannot attach libmpv to the Metal layer"
            return
        }
        if let assets = Bundle.main.url(forResource: "VideoMasks", withExtension: nil) {
            mm_ios_player_set_mask_directory(handle, assets.path)
        }
        guard deadline.check() else {
            mm_ios_player_destroy(handle)
            return
        }
        guard mm_ios_player_open_media(handle, input, resumePosition, resumePaused, protectedSource, mediaReferrer, sourcePluginId, localRecovery) else {
            mm_ios_player_destroy(handle)
            failure = "Cannot open the video"
            return
        }
        player = handle
        updateIdleTimer(playing: !resumePaused)
    }

    private func snapshot(_ player: OpaquePointer, statistics: Bool) throws -> [String: Any] {
        guard let data = mm_ios_player_snapshot(player, statistics) else { throw playbackError("Cannot read playback state") }
        defer { mm_ios_player_free_string(data) }
        guard var state = try JSONSerialization.jsonObject(with: Data(bytes: data, count: strlen(data))) as? [String: Any]
            else { throw playbackError("Invalid playback state") }
        if let message = state["error"] as? String {
            failure = message
            if let pip, backgrounded || UIApplication.shared.applicationState != .active {
                pictureChange(pip, active: false, closed: true)
                source = nil
            }
            destroyDecoder()
            updateIdleTimer(playing: false)
            throw playbackError(message)
        }
        if !statistics, let revision = state["trackRevision"] as? NSNumber, revision.uint64Value > 0 {
            // Prefetch alone must never replace a source. mpv identifies the
            // predecessor only after it has started the queued entry.
            if let queued = queuedMusic, (state["musicFrom"] as? NSNumber)?.uint64Value == queued.from {
                endedPicture = nil
                source = queued.url
                sourcePluginId = queued.pluginId
                mediaReferrer = ""
                localRecovery = ""
                resumePosition = 0
                confirmedPosition = 0
                resumedMusicFrom = queued.from
                queuedMusic = nil
            }
            // Keep the handover visible if the app went into the background
            // before the queue owner could observe the new decoder.
            if let resumedMusicFrom, !(state["musicFrom"] is NSNumber) { state["musicFrom"] = resumedMusicFrom }
            if let endedPicture {
                state["time"] = endedPicture.time
                if let duration = endedPicture.duration { state["duration"] = duration }
                state["paused"] = true
                state["ended"] = true
            } else if state["timeAvailable"] as? Bool != false, state["buffering"] as? Bool != true,
                      let time = state["time"] as? Double, time.isFinite, time >= 0 {
                resumePosition = time
                confirmedPosition = time
            } else {
                // A background cutoff or a signed URL replacement can read
                // this sample before the first post-seek timestamp arrives.
                state["time"] = confirmedPosition
                state["timeAvailable"] = false
            }
        }
        return state
    }

    func state(includeStatistics: Bool) throws -> String {
        if !deadline.check(), let releasedClock {
            return String(decoding: try JSONSerialization.data(withJSONObject: releasedClock), as: UTF8.self)
        }
        do {
            return try currentState(includeStatistics: includeStatistics)
        } catch {
            // Return decoder status codes in the state just like Android.
            // Expo can wrap a thrown NSError in a platform-specific sentence.
            guard let failure, failure.hasPrefix("media-") else { throw error }
            let state: [String: Any] = ["time": confirmedPosition, "timeAvailable": false, "duration": 0.0, "paused": true, "ended": false, "error": failure, "subtitleRows": 0]
            return String(decoding: try JSONSerialization.data(withJSONObject: state), as: UTF8.self)
        }
    }

    private func currentState(includeStatistics: Bool) throws -> String {
        if let failure {
            updateIdleTimer(playing: false)
            throw playbackError(failure)
        }
        var state: [String: Any] = ["time": confirmedPosition, "timeAvailable": false, "duration": 0.0, "paused": true, "ended": false, "subtitleRows": 0]
        if let player {
            state = try snapshot(player, statistics: false)
            if let pip, state["ended"] as? Bool == true {
                finishPicture(pip, last: state)
                // finishPicture can destroy or replace the decoder.
                if self.pip !== pip { return try currentState(includeStatistics: includeStatistics) }
            }
            state["pictureInPictureAvailable"] = pip != nil || canPresentPicture(player, state: state)
            state["pictureInPictureActive"] = pip?.started == true
            if protectedSource || pip != nil {
                state["playbackFilters"] = [String]()
                state["videoShaderAvailable"] = false
                state["videoMaskProviders"] = [String]()
            }
            if let device = picture.metal.device, ProcessInfo.processInfo.physicalMemory > 3 * 1024 * 1024 * 1024 {
                state["videoShaderTier"] = device.name.hasPrefix("Apple M") ? "hq" : "medium"
            } else {
                state["videoShaderTier"] = "fast"
            }
            if includeStatistics { state["statistics"] = try snapshot(player, statistics: true) }
            let playing = !backgrounded && (state["paused"] as? Bool == false) && (state["ended"] as? Bool != true)
            updateIdleTimer(playing: playing)
        } else {
            updateIdleTimer(playing: false)
        }
        return String(decoding: try JSONSerialization.data(withJSONObject: state), as: UTF8.self)
    }

    func setPaused(_ value: Bool?, revision: Int? = nil) throws {
        guard deadline.check() else { throw playbackError("expired") }
        if pip == nil, backgrounded || UIApplication.shared.applicationState != .active {
            if revision != nil { throw playbackError("Playback suspended") }
            resumePaused = true
            return
        }
        if revision == nil && player == nil && failure != nil && source != nil {
            failure = nil
            attempted = false
            resumePaused = value ?? false
            openIfReady()
        }
        guard let player else { throw playbackError("Open a video first") }
        let state = try snapshot(player, statistics: false)
        if let revision {
            guard revision > 0, state["trackRevision"] as? Int == revision else { throw playbackError("Playback changed") }
        }
        let ended = state["ended"] as? Bool == true
        let pause = value ?? (!ended && state["paused"] as? Bool == false)
        if ended && !pause {
            if let revision {
                guard try seekTrack(revision: revision, seconds: 0) else { throw playbackError("Playback changed") }
            } else { try seek(0) }
        }
        guard mm_ios_player_set_paused(player, pause) else { throw playbackError("Cannot change playback state") }
        resumePaused = pause
        updateIdleTimer(playing: !pause && !backgrounded)
    }

    func seek(_ seconds: Double) throws {
        guard let player = authorizedPlayer, mm_ios_player_seek(player, seconds) else { throw playbackError("Cannot seek the video") }
        endedPicture = nil
        resumePosition = max(0.0, seconds)
    }

    func seekTrack(revision: Int, seconds: Double) throws -> Bool {
        guard seconds.isFinite, seconds >= 0 else { throw playbackError("Invalid playback position") }
        guard let player = authorizedPlayer, let revision = UInt64(exactly: revision) else { return false }
        let applied = mm_ios_player_seek_track(player, revision, seconds)
        guard applied >= 0 else { throw playbackError("Cannot seek the track") }
        if applied == 1 {
            endedPicture = nil
            resumePosition = seconds
        }
        return applied == 1
    }

    func tracks() throws -> String {
        guard let player = authorizedPlayer, let data = mm_ios_player_tracks(player) else { throw playbackError("Cannot read playback tracks") }
        defer { mm_ios_player_free_string(data) }
        return String(cString: data)
    }

    func selectRendition(revision: Int, id: Int) throws {
        guard let player = authorizedPlayer, let revision = UInt64(exactly: revision), let id = UInt32(exactly: id),
              mm_ios_player_select_rendition(player, revision, id) else {
            throw playbackError("The requested rendition is unavailable")
        }
    }

    func selectTrack(revision: Int, subtitle: Bool, id: Int) throws {
        guard let player = authorizedPlayer, let revision = UInt64(exactly: revision), let id = UInt32(exactly: id),
              mm_ios_player_select_track(player, revision, subtitle, id) else {
            throw playbackError("The requested track is unavailable")
        }
    }

    func updateForegroundMask(revision: Int, update: String) throws {
        guard !protectedSource, pip == nil, let player = authorizedPlayer, let revision = UInt64(exactly: revision),
              mm_ios_player_update_foreground_mask(player, revision, update) else {
            throw playbackError("Foreground mask surface unavailable")
        }
    }

    func playbackFilter(revision: Int, request: String) throws -> String {
        guard !protectedSource, pip == nil, let player = authorizedPlayer, let revision = UInt64(exactly: revision),
              let reply = mm_ios_playback_filter(player, revision, request) else {
            throw playbackError("Playback filter unavailable")
        }
        defer { mm_ios_player_free_string(reply) }
        return String(cString: reply)
    }

    func timelinePreview(revision: Int, request: String) -> String {
        guard !protectedSource, pip == nil, let player = authorizedPlayer, let revision = UInt64(exactly: revision),
              let reply = mm_ios_timeline_preview(player, revision, request) else { return "empty" }
        defer { mm_ios_player_free_string(reply) }
        return String(cString: reply)
    }

    func setVideoShaders(revision: Int, selection: String) throws {
        guard !protectedSource, pip == nil, let player = authorizedPlayer, let revision = UInt64(exactly: revision),
              mm_ios_player_set_video_shaders(player, revision, selection, NSTemporaryDirectory()) else {
            throw playbackError("Video shader surface unavailable")
        }
    }

    func selectLibraryVideo(revision: Int, url: String) throws {
        guard !protectedSource, let player = authorizedPlayer, let revision = UInt64(exactly: revision),
              mm_ios_player_library_video(player, revision, url) else { throw playbackError("Video rendition unavailable") }
    }

    func queueMusic(revision: Int, url: String, gainDb: Double, sourcePluginId: String) throws {
        guard !protectedSource, pip == nil, let player = authorizedPlayer, let revision = UInt64(exactly: revision),
              mm_ios_player_music_queue(player, revision, url, gainDb, sourcePluginId) else { throw playbackError("Music queue unavailable") }
        queuedMusic = url.isEmpty ? nil : (revision, url, sourcePluginId)
    }

    func loadLibraryAudio(revision: Int, url: String) throws -> String {
        guard !protectedSource, let player = authorizedPlayer, let revision = UInt64(exactly: revision),
              let ids = mm_ios_player_library_audio(player, revision, url) else { throw playbackError("Library audio unavailable") }
        defer { mm_ios_player_free_string(ids) }
        return String(cString: ids)
    }

    func playbackLevel(_ revision: Int, _ key: String, _ value: Double) throws {
        guard let player = authorizedPlayer, let revision = UInt64(exactly: revision), mm_ios_player_set_level(player, revision, key, value)
          else { throw playbackError("Playback setting unavailable") }
    }

    func trackDelay(_ revision: Int, _ subtitle: Bool, _ milliseconds: Double) throws {
        guard let player = authorizedPlayer, let revision = UInt64(exactly: revision), mm_ios_player_track_delay(player, revision, subtitle, milliseconds)
          else { throw playbackError("Track delay unavailable") }
    }

    func subtitleControl(revision: Int, request: String) throws -> Int {
        guard let player = authorizedPlayer, let revision = UInt64(exactly: revision) else { throw playbackError("Subtitle control unavailable") }
        let id = mm_ios_player_subtitle_control(player, revision, request)
        guard id >= 0 else { throw playbackError("Subtitle control unavailable") }
        return Int(id)
    }

    func loadRemoteSubtitle(revision: Int, source: String, title: String, language: String) throws -> Int {
        guard let player = authorizedPlayer, let revision = UInt64(exactly: revision) else { throw playbackError("Cannot load the subtitle") }
        let id = mm_ios_player_add_remote_subtitle(player, revision, source, title, language)
        guard id > 0 else { throw playbackError("Cannot load the subtitle") }
        return Int(id)
    }
}

public final class TVPlaybackModule: Module {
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

    public func definition() -> ModuleDefinition {
        Name("TVPlayback")
        AsyncFunction("offlineFileSize") { (slot: String, id: String, limit: Int) in
            try offlineFileSize(slot, id, limit)
        }
        Function("qualityNetwork") { self.networkClass() }
        Function("displayLanguage") { (tag: String, locale: String) in
            Locale(identifier: locale).localizedString(forIdentifier: Locale.canonicalLanguageIdentifier(from: tag))
        }
        Function("thirdPartyNotices") { () -> String in
            guard let url = Bundle.main.url(forResource: "MediaManager-Licenses", withExtension: "txt"),
                  let text = try? String(contentsOf: url, encoding: .utf8) else {
                return ""
            }
            return text
        }
        View(TVPlaybackView.self) {
            Events("onSurfaceAttached", "onPictureInPictureChange")
            Prop("source") { (view: TVPlaybackView, value: String?) in view.setSource(value) }
            AsyncFunction("openNetwork") { (view: TVPlaybackView, url: String, _: String, position: Double, paused: Bool, protectedContent: Bool, options: [String: String]) in
                try view.openNetwork(url, position: position, paused: paused, protectedContent: protectedContent,
                                     options: options)
            }
            AsyncFunction("updateForegroundMask") { (view: TVPlaybackView, revision: Int, update: String) in
                try view.updateForegroundMask(revision: revision, update: update)
            }
            AsyncFunction("playbackFilter") { (view: TVPlaybackView, revision: Int, request: String) in
                try view.playbackFilter(revision: revision, request: request)
            }
            AsyncFunction("timelinePreview") { (view: TVPlaybackView, revision: Int, request: String) in
                view.timelinePreview(revision: revision, request: request)
            }
            AsyncFunction("setVideoShaders") { (view: TVPlaybackView, revision: Int, selection: String) in
                try view.setVideoShaders(revision: revision, selection: selection)
            }
            AsyncFunction("playbackState") { (view: TVPlaybackView, includeStatistics: Bool) in
                try view.state(includeStatistics: includeStatistics)
            }
            AsyncFunction("pictureInPicture") { (view: TVPlaybackView, revision: Int, exit: Bool, live: Bool, expiresAtMs: Double, promise: Promise) in
                view.pictureInPicture(revision: revision, exit: exit, live: live, expiresAtMs: expiresAtMs, promise: promise)
            }
            AsyncFunction("setPaused") { (view: TVPlaybackView, value: Bool?) in try view.setPaused(value) }
            AsyncFunction("setTrackPaused") { (view: TVPlaybackView, revision: Int, value: Bool?) in
                try view.setPaused(value, revision: revision)
            }
            AsyncFunction("seek") { (view: TVPlaybackView, seconds: Double) in try view.seek(seconds) }
            AsyncFunction("seekTrack") { (view: TVPlaybackView, revision: Int, seconds: Double) in
                try view.seekTrack(revision: revision, seconds: seconds)
            }
            AsyncFunction("playbackTracks") { (view: TVPlaybackView) in try view.tracks() }
            AsyncFunction("selectRendition") { (view: TVPlaybackView, revision: Int, id: Int) in
                try view.selectRendition(revision: revision, id: id)
            }
            AsyncFunction("selectPlaybackTrack") { (view: TVPlaybackView, revision: Int, subtitle: Bool, id: Int) in
                try view.selectTrack(revision: revision, subtitle: subtitle, id: id)
            }
            AsyncFunction("selectLibraryVideo") { (view: TVPlaybackView, revision: Int, url: String) in
                try view.selectLibraryVideo(revision: revision, url: url)
            }

            AsyncFunction("queueMusic") { (view: TVPlaybackView, revision: Int, url: String, gainDb: Double, sourcePluginId: String) in
                try view.queueMusic(revision: revision, url: url, gainDb: gainDb, sourcePluginId: sourcePluginId)
            }
            AsyncFunction("loadLibraryAudio") { (view: TVPlaybackView, revision: Int, url: String) in
                try view.loadLibraryAudio(revision: revision, url: url)
            }
            AsyncFunction("playbackLevel") { (view: TVPlaybackView, revision: Int, key: String, value: Double) in
                try view.playbackLevel(revision, key, value)
            }
            AsyncFunction("trackDelay") { (view: TVPlaybackView, revision: Int, subtitle: Bool, milliseconds: Double) in
                try view.trackDelay(revision, subtitle, milliseconds)
            }
            AsyncFunction("subtitleControl") { (view: TVPlaybackView, revision: Int, request: String) in
                try view.subtitleControl(revision: revision, request: request)
            }
            AsyncFunction("loadRemoteSubtitle") { (view: TVPlaybackView, revision: Int, source: String, title: String, language: String) in
                try view.loadRemoteSubtitle(revision: revision, source: source, title: title, language: language)
            }
        }
    }
}
