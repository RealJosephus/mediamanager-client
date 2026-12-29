#if MM_LIBMPV || SWIFT_PACKAGE
import Foundation
import CryptoKit
import AVFoundation
import AVKit
import UIKit
import UniformTypeIdentifiers
#if canImport(PlaybackBridge)
import PlaybackBridge
#endif

struct NativePlaybackError: LocalizedError {
    let message: String
    init(_ message: String) { self.message = message }
    var errorDescription: String? { message }
}

// A live playlist can expose a finite, seekable buffer. Its duration must
// never appear as the end of the programme in the system controls.
struct PictureTimeline {
    let range: CMTimeRange
    let seekLimit: Double?

    init(_ state: [String: Any], live: Bool) {
        if live {
            range = CMTimeRange(start: .zero, duration: .positiveInfinity)
            seekLimit = nil
        } else if let seconds = state["duration"] as? Double, seconds.isFinite, seconds > 0 {
            range = CMTimeRange(start: .zero, duration: CMTime(seconds: seconds, preferredTimescale: 1000000))
            seekLimit = state["seekable"] as? Bool == true ? seconds : nil
        } else {
            range = .invalid
            seekLimit = nil
        }
    }
}

private struct PictureState {
    let timeline: PictureTimeline
    var time: Double
    var paused: Bool

    init(_ state: [String: Any], live: Bool) {
        timeline = PictureTimeline(state, live: live)
        time = state["time"] as? Double ?? 0
        paused = state["paused"] as? Bool ?? true
    }
}

private final class PlaybackFile {
    let url: URL
    private let scoped: Bool

    init(_ url: URL) {
        self.url = url
        scoped = url.startAccessingSecurityScopedResource()
    }

    deinit { if scoped { url.stopAccessingSecurityScopedResource() } }
}

@MainActor
final class NativePlaybackSession: NSObject, UIDocumentPickerDelegate, UIAdaptivePresentationControllerDelegate {
    private let surface: PlaybackVideoSurface
    private var player: OpaquePointer?
    private var file: PlaybackFile?
    private var protectedSource = false
    private var title: String?
    private(set) var usingMovieSamples = false
    private enum PicturePhase { case starting, active, stopping }
    private(set) var pip: AVPictureInPictureController?
    private var pipPhase: PicturePhase?
    private var pipState: PictureState?
    private var pipTick: DispatchWorkItem?
    private var pipReady: NSKeyValueObservation?
    private var pipTimeout: DispatchWorkItem?
    private var pipCommand: ((Result<Void, Error>) -> Void)?
    private var pipRevision: UInt64?
    private var pipLive = false
    private var restoringWindow = false
    private var pendingMetal: Result<Void, Error>?
    private var activation: NSObjectProtocol?
    private var outputFailure: NativePlaybackError?
    private var networkDeadline: UInt64?
    private var expiry: DispatchWorkItem?
    private var expiredClock: [String: Any]?
    private var clock = PlaybackClock()
    private var endedPicture: [String: Any]?
    private weak var picker: UIDocumentPickerViewController?
    private var selection: ((Result<Void, Error>) -> Void)?

    init(surface: PlaybackVideoSurface) {
        self.surface = surface
        super.init()
        activation = NotificationCenter.default.addObserver(forName: UIApplication.didBecomeActiveNotification,
            object: nil, queue: .main) { [weak self] _ in
                guard let self else { return }
                self.expireIfDue()
                guard let result = self.pendingMetal else { return }
                self.restoreMetal(result)
            }
    }
    deinit {
        expiry?.cancel()
        pipTick?.cancel()
        if let activation { NotificationCenter.default.removeObserver(activation) }
        if let player { mm_ios_player_destroy(player) }
    }

    func open(_ url: URL, paused: Bool = false) throws {
        guard url.isFileURL else { throw NativePlaybackError("Choose a local document") }
        let next = PlaybackFile(url)
        guard FileManager.default.isReadableFile(atPath: url.path) else {
            throw NativePlaybackError("Cannot read the selected document")
        }
        try openSource(url.path, title: url.lastPathComponent, seconds: 0, paused: paused)
        file = next
        protectedSource = false
    }

    func openNetwork(_ address: String, title: String, seconds: Double, paused: Bool, protectedContent: Bool = false,
                     referrer: String = "", sourcePluginId: String = "", localRecovery: String = "",
                     expiresAtMs: UInt64? = nil) throws {
        if let expiresAtMs, expiresAtMs > 9_007_199_254_740_991 || Double(expiresAtMs) <= Date().timeIntervalSince1970 * 1000 {
            throw NativePlaybackError("expired")
        }
        try openSource(address, title: title, seconds: seconds, paused: paused, protectedContent: protectedContent,
                       referrer: referrer, sourcePluginId: sourcePluginId, localRecovery: localRecovery, expiresAtMs: expiresAtMs)
        protectedSource = protectedContent
        if let expiresAtMs {
            networkDeadline = expiresAtMs
            expireIfDue()
            if expiredClock != nil { throw NativePlaybackError("expired") }
            scheduleExpiry(expiresAtMs)
        }
    }

    private func scheduleExpiry(_ deadline: UInt64) {
        // WKWebView timers can be suspended while AVKit owns the picture.
        // Keep Dispatch's nanosecond conversion inside its representable
        // range even when the source supplies a distant millisecond epoch.
        let at = min(deadline, UInt64(Date().timeIntervalSince1970 * 1000) + 86_400_000)
        let end = timespec(tv_sec: Int(at / 1000), tv_nsec: Int(at % 1000) * 1_000_000)
        let work = DispatchWorkItem { [weak self] in
            guard let self, self.networkDeadline == deadline else { return }
            self.expireIfDue()
            if self.networkDeadline == deadline { self.scheduleExpiry(deadline) }
        }
        expiry?.cancel()
        expiry = work
        DispatchQueue.main.asyncAfter(wallDeadline: DispatchWallTime(timespec: end), execute: work)
    }

    private var authorizedPlayer: OpaquePointer? {
        expireIfDue()
        return player
    }

    private func expireIfDue() {
        guard let networkDeadline, Double(networkDeadline) <= Date().timeIntervalSince1970 * 1000 else { return }
        stop(expiredClock: transportClock() ?? [:])
    }

    private func transportClock() -> [String: Any]? {
        if let endedPicture { return endedPicture }
        if let player, let last = try? readJSON(mm_ios_player_snapshot(player, false)) { clock.observe(last) }
        return clock.confirmed
    }

    private func openSource(_ input: String, title: String, seconds: Double, paused: Bool, protectedContent: Bool = false,
                            referrer: String = "", sourcePluginId: String = "", localRecovery: String = "",
                            expiresAtMs: UInt64? = nil) throws {
        stop()
        surface.resumeMetal()
        surface.isHidden = false
        surface.superview?.layoutIfNeeded()
        // MoltenVK can request its first drawable while mpv is still opening the file.
        CATransaction.flush()
        defer { if player == nil { surface.isHidden = true } }
#if targetEnvironment(simulator)
        let allowSoftware = true
#else
        let allowSoftware = false
#endif
        guard let handle = mm_ios_player_create(Unmanaged.passUnretained(surface.metalLayer).toOpaque(), allowSoftware)
            else { throw NativePlaybackError("Cannot attach libmpv to the Metal layer") }
        if let assets = Bundle.main.url(forResource: "VideoMasks", withExtension: nil) {
            mm_ios_player_set_mask_directory(handle, assets.path)
        }
        if let expiresAtMs, Double(expiresAtMs) <= Date().timeIntervalSince1970 * 1000 {
            mm_ios_player_destroy(handle)
            throw NativePlaybackError("expired")
        }
        guard mm_ios_player_open_media(handle, input, seconds, paused, protectedContent, referrer, sourcePluginId, localRecovery) else {
            mm_ios_player_destroy(handle)
            throw NativePlaybackError("Cannot open the selected media")
        }
        player = handle
        self.title = title
    }

    func seek(_ seconds: Double) throws {
        guard let player = authorizedPlayer, mm_ios_player_seek(player, seconds) else { throw NativePlaybackError("Cannot seek the media") }
        endedPicture = nil
        pipState?.time = seconds
        pip?.invalidatePlaybackState()
    }

    func setPaused(_ paused: Bool) throws {
        guard let player = authorizedPlayer, mm_ios_player_set_paused(player, paused) else { throw NativePlaybackError("Cannot change playback state") }
        if !paused { endedPicture = nil }
        pipState?.paused = paused
        pip?.invalidatePlaybackState()
    }

    func setMovieSamples(_ enabled: Bool) throws {
        guard let player else { throw NativePlaybackError("Open a movie first") }
        guard usingMovieSamples != enabled else { return }
        if enabled {
            let state = try snapshot()
            guard self.player == player, !protectedSource, mm_ios_player_can_output_samples(player) else {
                throw NativePlaybackError("Sample output is unavailable for this movie")
            }
            guard surface.attachMovieSamples(at: state["time"] as? Double ?? 0, paused: state["paused"] as? Bool ?? true)
                else { throw NativePlaybackError("Cannot create the sample presentation clock") }
        }
        let target = enabled ? Unmanaged.passUnretained(surface.sampleLayer).toOpaque() : nil
        guard mm_ios_player_set_sample_output(player, target) else {
            if enabled { surface.resumeMetal() }
            throw NativePlaybackError("Cannot switch video output")
        }
        usingMovieSamples = enabled
        if !enabled { surface.resumeMetal() }
    }

    private func readJSON(_ pointer: UnsafeMutablePointer<CChar>?) throws -> [String: Any] {
        guard let value = pointer else { throw NativePlaybackError("Cannot read playback state") }
        defer { mm_ios_player_free_string(value) }
        let data = Data(bytes: value, count: strlen(value))
        guard let result = try JSONSerialization.jsonObject(with: data) as? [String: Any] else {
            throw NativePlaybackError("Invalid playback state")
        }
        return result
    }

    func fingerprint(revision: UInt64, completion: @escaping (Result<[String: Any], Error>) -> Void) throws {
        guard let file, revision > 0, (try snapshot()["trackRevision"] as? NSNumber)?.uint64Value == revision else {
            throw NativePlaybackError("The selected media has changed")
        }
        // Retain the document's security scope until the background read has closed its handle.
        DispatchQueue.global(qos: .utility).async {
            let result = Result { () throws -> [String: Any] in
                try withExtendedLifetime(file) {
                    let handle = try FileHandle(forReadingFrom: file.url)
                    defer { try? handle.close() }
                    let size = try handle.seekToEnd()
                    try handle.seek(toOffset: 0)
                    var digest = Insecure.MD5(), remaining = 16 * 1024 * 1024
                    while remaining > 0, let data = try handle.read(upToCount: min(remaining, 64 * 1024)), !data.isEmpty {
                        digest.update(data: data)
                        remaining -= data.count
                    }
                    return ["fileSizeBytes": size, "prefixMd5": digest.finalize().map { String(format: "%02x", $0) }.joined()]
                }
            }
            DispatchQueue.main.async { completion(result) }
        }
    }

    func tracks() throws -> [String: Any] {
        guard let player = authorizedPlayer else { return ["revision": 0, "tracks": []] }
        return try readJSON(mm_ios_player_tracks(player))
    }

    func selectRendition(revision: UInt64, id: UInt32) throws {
        guard let player = authorizedPlayer, mm_ios_player_select_rendition(player, revision, id) else {
            throw NativePlaybackError("The requested rendition is unavailable")
        }
    }

    func selectTrack(revision: UInt64, subtitle: Bool, id: UInt32) throws {
        guard let player = authorizedPlayer, mm_ios_player_select_track(player, revision, subtitle, id) else {
            throw NativePlaybackError("The requested track is unavailable")
        }
    }

    func updateForegroundMask(revision: UInt64, update: String) throws {
        guard !protectedSource, !usingMovieSamples, let player = authorizedPlayer,
              mm_ios_player_update_foreground_mask(player, revision, update) else {
            throw NativePlaybackError("Foreground mask surface unavailable")
        }
    }

    func playbackFilter(revision: UInt64, request: String) throws -> String {
        guard !protectedSource, !usingMovieSamples, let player = authorizedPlayer,
              let reply = mm_ios_playback_filter(player, revision, request) else {
            throw NativePlaybackError("Playback filter unavailable")
        }
        defer { mm_ios_player_free_string(reply) }
        return String(cString: reply)
    }

    func timelinePreview(revision: UInt64, request: String) -> String {
        guard !protectedSource, !usingMovieSamples, let player = authorizedPlayer,
              let reply = mm_ios_timeline_preview(player, revision, request) else { return "empty" }
        defer { mm_ios_player_free_string(reply) }
        return String(cString: reply)
    }

    func setVideoShaders(revision: UInt64, selection: String) throws {
        guard !protectedSource, !usingMovieSamples, let player = authorizedPlayer,
              mm_ios_player_set_video_shaders(player, revision, selection, NSTemporaryDirectory()) else {
            throw NativePlaybackError("Video shader surface unavailable")
        }
    }

    func setPlaybackLevel(revision: UInt64, key: String, value: Double) throws {
        guard let player = authorizedPlayer, mm_ios_player_set_level(player, revision, key, value) else {
            throw NativePlaybackError("Cannot change this playback setting")
        }
    }

    func setTrackDelay(revision: UInt64, subtitle: Bool, milliseconds: Double) throws {
        guard let player = authorizedPlayer, mm_ios_player_track_delay(player, revision, subtitle, milliseconds) else {
            throw NativePlaybackError("Cannot change the playback track delay")
        }
    }

    func selectLibraryVideo(revision: UInt64, url: String) throws {
        guard !protectedSource, !usingMovieSamples, let player = authorizedPlayer,
              mm_ios_player_library_video(player, revision, url) else { throw NativePlaybackError("Video rendition unavailable") }
    }

    func queueMusic(revision: UInt64, url: String, gainDb: Double, sourcePluginId: String) throws {
        guard !protectedSource, !usingMovieSamples, let player = authorizedPlayer,
              mm_ios_player_music_queue(player, revision, url, gainDb, sourcePluginId) else { throw NativePlaybackError("Music queue unavailable") }
    }

    func loadLibraryAudio(revision: UInt64, url: String) throws -> String {
        guard !protectedSource, !usingMovieSamples, let player = authorizedPlayer,
              let ids = mm_ios_player_library_audio(player, revision, url) else { throw NativePlaybackError("Library audio unavailable") }
        defer { mm_ios_player_free_string(ids) }
        return String(cString: ids)
    }

    func subtitleControl(revision: UInt64, request: String) throws -> Int {
        guard let player = authorizedPlayer else { throw NativePlaybackError("Open a movie first") }
        let id = mm_ios_player_subtitle_control(player, revision, request)
        guard id >= 0 else { throw NativePlaybackError("Subtitle control unavailable") }
        return Int(id)
    }

    func loadRemoteSubtitle(revision: UInt64, source: String, title: String, language: String) throws -> UInt32 {
        guard let player = authorizedPlayer else { throw NativePlaybackError("Open a movie first") }
        let id = mm_ios_player_add_remote_subtitle(player, revision, source, title, language)
        guard id != 0 else { throw NativePlaybackError("The requested subtitle is unavailable") }
        return id
    }

    func snapshot(statistics: Bool = false) throws -> [String: Any] {
        expireIfDue()
        if let outputFailure { throw outputFailure }
        guard let player else {
            if statistics { return [:] }
            var idle: [String: Any] = ["title": NSNull(), "time": 0.0, "duration": 0.0, "paused": true, "ended": false, "subtitleRows": 0]
            if let expiredClock {
                idle["networkPlaybackError"] = "expired"
                for key in ["time", "duration", "paused", "ended"] { idle[key] = expiredClock[key] ?? idle[key] }
            }
            return idle
        }
        var result = try readJSON(mm_ios_player_snapshot(player, statistics))
        if let message = result["error"] as? String {
            let failure = NativePlaybackError(message)
            stop(expiredClock: nil, failure: failure)
            throw failure
        }
        if !statistics {
            if let pip {
                updatePicture(pip, state: result)
                guard self.player == player else { throw outputFailure ?? NativePlaybackError("Playback closed") }
            }
            if let endedPicture {
                if (endedPicture["trackRevision"] as? NSNumber) == (result["trackRevision"] as? NSNumber) {
                    result.merge(endedPicture) { _, last in last }
                } else { self.endedPicture = nil }
            }
            clock.observe(result)
            if result["timeAvailable"] as? Bool == false, let last = clock.confirmed,
               (last["trackRevision"] as? NSNumber) == (result["trackRevision"] as? NSNumber) {
                result["time"] = last["time"]
            }
            if protectedSource || usingMovieSamples { result["playbackFilters"] = [String]() }
            if protectedSource || usingMovieSamples { result["videoShaderAvailable"] = false }
            if protectedSource || usingMovieSamples { result["videoMaskProviders"] = [String]() }
            if let device = surface.metalLayer.device, ProcessInfo.processInfo.physicalMemory > 3 * 1024 * 1024 * 1024 {
                result["videoShaderTier"] = device.name.hasPrefix("Apple M") ? "hq" : "medium"
            } else {
                result["videoShaderTier"] = "fast"
            }
            result["title"] = title
            if !protectedSource, endedPicture == nil, AVPictureInPictureController.isPictureInPictureSupported() {
                let active = pip?.isPictureInPictureActive == true
                result["pictureInPictureActive"] = active
                result["pictureInPictureAvailable"] = pipCommand == nil && pipPhase != .stopping && (active ||
                    !usingMovieSamples && pip == nil && mm_ios_player_can_output_samples(player))
            }
        }
        return result
    }

    func stop() { stop(expiredClock: nil) }

    func stopWithClock() -> [String: Any]? {
        let last = expiredClock ?? transportClock()
        stop()
        return last
    }

    private func stop(expiredClock: [String: Any]?, failure: NativePlaybackError? = nil) {
        expiry?.cancel()
        expiry = nil
        networkDeadline = nil
        self.expiredClock = expiredClock
        // A decoder failure can destroy the handle before JS sends Stop.
        // Keep the paired revision and clock for that one final read.
        if failure == nil { clock = PlaybackClock() }
        endedPicture = nil
        outputFailure = failure
        pendingMetal = nil
        disconnectPicture()
        if let player { self.player = nil; mm_ios_player_destroy(player) }
        if usingMovieSamples { surface.resumeMetal(); usingMovieSamples = false }
        file = nil
        title = nil
        surface.isHidden = true
        finishPiPCommand(.failure(failure ?? NativePlaybackError(expiredClock == nil ? "Playback closed" : "expired")))
    }

    func close() {
        let sheet = picker
        sheet?.delegate = nil
        sheet?.presentationController?.delegate = nil
        if selection != nil { finish(.success(())) }
        sheet?.dismiss(animated: false)
        stop()
    }

    // AVKit queries can re-enter while a renderer is changing. Reading mpv
    // here could drain an error before the owner can release the picture.
    private func queryState(_ controller: AVPictureInPictureController) -> PictureState? {
        guard controller === pip, pipPhase != .stopping else { return nil }
        if let networkDeadline, Double(networkDeadline) <= Date().timeIntervalSince1970 * 1000 { return nil }
        return pipState
    }

    func chooseFile(from host: UIViewController, audioOnly: Bool = false, completion: @escaping (Result<Void, Error>) -> Void) {
        var presenter = host
        while let presented = presenter.presentedViewController, !presented.isBeingDismissed {
            presenter = presented
        }
        guard selection == nil, presenter.viewIfLoaded?.window != nil, !presenter.isBeingDismissed else {
            completion(.failure(NativePlaybackError("The document picker is unavailable")))
            return
        }
        let audioTypes: [UTType] = [.audio] + ["m4b", "mka", "dts", "truehd", "dsf", "dff"].compactMap { UTType(filenameExtension: $0) }
        let sheet = UIDocumentPickerViewController(forOpeningContentTypes: audioOnly ? audioTypes : [.item], asCopy: false)
        if let directory = file?.url.deletingLastPathComponent(), directory != Bundle.main.bundleURL {
            sheet.directoryURL = directory
        } else {
            sheet.directoryURL = FileManager.default.urls(for: .documentDirectory, in: .userDomainMask).first
        }
        selection = completion
        picker = sheet
        sheet.delegate = self
        presenter.present(sheet, animated: true)
        sheet.presentationController?.delegate = self
    }

    private func finish(_ result: Result<Void, Error>) {
        let callback = selection
        selection = nil
        picker = nil
        callback?(result)
    }

    func documentPicker(_ controller: UIDocumentPickerViewController, didPickDocumentsAt urls: [URL]) {
        guard controller === picker else { return }
        guard let url = urls.first else { finish(.success(())); return }
        finish(Result { try open(url) })
    }

    func documentPickerWasCancelled(_ controller: UIDocumentPickerViewController) {
        if controller === picker { finish(.success(())) }
    }

    func presentationControllerDidDismiss(_ controller: UIPresentationController) {
        if controller.presentedViewController === picker { finish(.success(())) }
    }
}

extension NativePlaybackSession: AVPictureInPictureControllerDelegate, AVPictureInPictureSampleBufferPlaybackDelegate {
    func pictureInPicture(revision: UInt64, exit: Bool, live: Bool, _ completion: @escaping (Result<Void, Error>) -> Void) {
        do {
            let state = try snapshot()
            guard revision > 0, (state["trackRevision"] as? NSNumber)?.uint64Value == revision else {
                throw NativePlaybackError("The selected media has changed")
            }
            guard state["pictureInPictureAvailable"] as? Bool == true, surface.window != nil,
                  UIApplication.shared.applicationState == .active else {
                throw NativePlaybackError("Picture in Picture is unavailable for this movie")
            }
            if exit {
                guard let pip, pipPhase == .active, pipRevision == revision, pip.isPictureInPictureActive else {
                    throw NativePlaybackError("The selected picture is no longer active")
                }
                restoringWindow = true
                pipPhase = .stopping
                waitForPiP(pip, completion)
                pip.stopPictureInPicture()
                return
            }
            guard pip == nil else { throw NativePlaybackError("Picture in Picture is already active") }
            try setMovieSamples(true)
            let controller = AVPictureInPictureController(contentSource: surface.pictureInPictureSource(delegate: self))
            pipLive = live
            pipState = PictureState(state, live: live)
            controller.requiresLinearPlayback = pipState?.timeline.seekLimit == nil
            pip = controller
            pipPhase = .starting
            pipRevision = revision
            restoringWindow = false
            controller.delegate = self
            waitForPiP(controller, completion)
            watchPicture(controller)
            pipReady = controller.observe(\.isPictureInPicturePossible, options: [.initial, .new]) { [weak self] controller, _ in
                DispatchQueue.main.async {
                    guard let self, self.pip === controller, self.pipReady != nil, controller.isPictureInPicturePossible,
                          self.refreshPicture(controller) != nil else { return }
                    self.pipReady = nil
                    controller.startPictureInPicture()
                }
            }
        } catch { completion(.failure(error)) }
    }

    private func waitForPiP(_ controller: AVPictureInPictureController, _ completion: @escaping (Result<Void, Error>) -> Void) {
        pipCommand = completion
        watchTransition(controller)
    }

    private func watchTransition(_ controller: AVPictureInPictureController) {
        pipTimeout?.cancel()
        let expected = pipPhase
        let timeout = DispatchWorkItem { [weak self, weak controller] in
            guard let self, let controller, self.pip === controller, self.pipPhase == expected else { return }
            self.endPiP(controller, .failure(NativePlaybackError("Picture in Picture did not respond")))
        }
        pipTimeout = timeout
        DispatchQueue.main.asyncAfter(deadline: .now() + 8, execute: timeout)
    }

    private func finishPiPCommand(_ result: Result<Void, Error>) {
        pipReady = nil
        pipTimeout?.cancel()
        pipTimeout = nil
        let callback = pipCommand
        pipCommand = nil
        callback?(result)
    }

    private func failPicture(_ error: NativePlaybackError) {
        // A system-initiated stop can fail after the start command resolved.
        // Preserve the error for playback_status until stop or a new open.
        stop(expiredClock: nil, failure: error)
    }

    private func updatePicture(_ controller: AVPictureInPictureController, state: [String: Any]) {
        guard pip === controller else { return }
        let current = (state["trackRevision"] as? NSNumber)?.uint64Value == pipRevision
        let finished = state["ended"] as? Bool == true
        if !current || finished {
            // Switching back to Metal can reset the reported EOF. Keep this
            // movie's terminal clock until Stop, a seek or a new open.
            if current && finished {
                var terminal = state
                if let player, mm_ios_player_set_paused(player, true) { terminal["paused"] = true }
                clock.observe(terminal)
                endedPicture = clock.confirmed
            }
            let result: Result<Void, Error> = pipPhase == .stopping ? .success(()) : .failure(NativePlaybackError("Playback closed"))
            endPiP(controller, result, pauseInBackground: false)
            return
        }
        let previous = pipState
        let next = PictureState(state, live: pipLive)
        pipState = next
        guard pipPhase != .stopping else { return }
        let linear = next.timeline.seekLimit == nil
        if controller.requiresLinearPlayback != linear { controller.requiresLinearPlayback = linear }
        if previous?.paused != next.paused || previous?.timeline.range != next.timeline.range {
            controller.invalidatePlaybackState()
        }
    }

    private func refreshPicture(_ controller: AVPictureInPictureController) -> PictureState? {
        guard pip === controller else { return nil }
        expireIfDue()
        guard pip === controller, let player else { return nil }
        do {
            let state = try readJSON(mm_ios_player_snapshot(player, false))
            if let message = state["error"] as? String { throw NativePlaybackError(message) }
            clock.observe(state)
            updatePicture(controller, state: state)
            return queryState(controller)
        } catch {
            failPicture(error as? NativePlaybackError ?? NativePlaybackError("media-video-output"))
            return nil
        }
    }

    // WKWebView can suspend while AVKit is the only visible window.
    private func watchPicture(_ controller: AVPictureInPictureController) {
        let tick = DispatchWorkItem { [weak self, weak controller] in
            guard let self, let controller, self.refreshPicture(controller) != nil else { return }
            self.watchPicture(controller)
        }
        pipTick = tick
        DispatchQueue.main.asyncAfter(deadline: .now() + 1, execute: tick)
    }

    private func restoreMetal(_ result: Result<Void, Error>) {
        pendingMetal = nil
        do {
            try setMovieSamples(false)
            finishPiPCommand(result)
        } catch { failPicture(NativePlaybackError("media-video-output")) }
    }

    private func disconnectPicture() {
        let controller = pip
        pip = nil
        pipPhase = nil
        pipState = nil
        pipTick?.cancel()
        pipTick = nil
        pipRevision = nil
        pipLive = false
        restoringWindow = false
        pipReady = nil
        pipTimeout?.cancel()
        controller?.delegate = nil
        controller?.stopPictureInPicture()
        controller?.contentSource = nil
    }

    private func endPiP(_ controller: AVPictureInPictureController, _ result: Result<Void, Error>, pauseInBackground: Bool = true) {
        guard pip === controller else { return }
        let restoring = restoringWindow
        disconnectPicture()
        if UIApplication.shared.applicationState != .active {
            // Closing the system window must not leave the movie playing
            // unseen. Restoring it keeps the original playback transport.
            pendingMetal = result
            if pauseInBackground && !restoring { try? setPaused(true) }
            return
        }
        restoreMetal(result)
    }

    func pictureInPictureControllerDidStartPictureInPicture(_ controller: AVPictureInPictureController) {
        guard controller === pip, pipPhase == .starting, refreshPicture(controller) != nil else { return }
        pipPhase = .active
        finishPiPCommand(.success(()))
    }

    func pictureInPictureController(_ controller: AVPictureInPictureController, failedToStartPictureInPictureWithError error: Error) {
        guard pipPhase == .starting else { return }
        endPiP(controller, .failure(error))
    }

    func pictureInPictureControllerWillStopPictureInPicture(_ controller: AVPictureInPictureController) {
        // A system dismissal does not go through the app's exit command.
        // Retire controls before AVKit can send a final Play or Skip.
        guard controller === pip, pipPhase != .stopping else { return }
        let starting = pipPhase == .starting
        pipPhase = .stopping
        if starting { finishPiPCommand(.failure(NativePlaybackError("Picture in Picture stopped"))) }
        if controller === pip { watchTransition(controller) }
    }

    func pictureInPictureControllerDidStopPictureInPicture(_ controller: AVPictureInPictureController) {
        guard controller === pip else { return }
        // A system close can precede the next clock tick. Resolve EOF or a
        // changed track before deciding whether to pause unseen playback.
        _ = refreshPicture(controller)
        endPiP(controller, restoringWindow ? .success(()) : .failure(NativePlaybackError("Picture in Picture stopped")))
    }

    func pictureInPictureController(_ controller: AVPictureInPictureController, restoreUserInterfaceForPictureInPictureStopWithCompletionHandler completion: @escaping (Bool) -> Void) {
        guard controller === pip else { completion(false); return }
        pictureInPictureControllerWillStopPictureInPicture(controller)
        restoringWindow = surface.window != nil
        completion(restoringWindow)
    }

    func pictureInPictureController(_ controller: AVPictureInPictureController, setPlaying playing: Bool) {
        guard pipPhase == .active, refreshPicture(controller) != nil else { return }
        try? setPaused(!playing)
    }

    func pictureInPictureControllerIsPlaybackPaused(_ controller: AVPictureInPictureController) -> Bool {
        queryState(controller)?.paused ?? true
    }

    func pictureInPictureControllerTimeRangeForPlayback(_ controller: AVPictureInPictureController) -> CMTimeRange {
        queryState(controller)?.timeline.range ?? .invalid
    }

    func pictureInPictureController(_ controller: AVPictureInPictureController, skipByInterval interval: CMTime,
                                    completion completionHandler: @escaping () -> Void) {
        defer { completionHandler() }
        guard pipPhase == .active, let state = refreshPicture(controller), let player, let pipRevision,
              state.time.isFinite, let duration = state.timeline.seekLimit, interval.seconds.isFinite else { return }
        let target = max(0, min(duration, state.time + interval.seconds))
        if mm_ios_player_seek_track(player, pipRevision, target) == 1 {
            pipState?.time = target
            controller.invalidatePlaybackState()
        }
    }

    func pictureInPictureController(_ controller: AVPictureInPictureController, didTransitionToRenderSize size: CMVideoDimensions) {}
}
#endif
