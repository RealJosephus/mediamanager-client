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
    private var pip: AVPictureInPictureController?
    private var pipReady: NSKeyValueObservation?
    private var pipTimeout: DispatchWorkItem?
    private var pipStart: ((Result<Void, Error>) -> Void)?
    private weak var picker: UIDocumentPickerViewController?
    private var selection: ((Result<Void, Error>) -> Void)?

    init(surface: PlaybackVideoSurface) { self.surface = surface }
    deinit { if let player { mm_ios_player_destroy(player) } }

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
                     referrer: String = "", sourcePluginId: String = "", localRecovery: String = "") throws {
        try openSource(address, title: title, seconds: seconds, paused: paused, protectedContent: protectedContent,
                       referrer: referrer, sourcePluginId: sourcePluginId, localRecovery: localRecovery)
        protectedSource = protectedContent
    }

    private func openSource(_ input: String, title: String, seconds: Double, paused: Bool, protectedContent: Bool = false,
                            referrer: String = "", sourcePluginId: String = "", localRecovery: String = "") throws {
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
        guard mm_ios_player_open_media(handle, input, seconds, paused, protectedContent, referrer, sourcePluginId, localRecovery) else {
            mm_ios_player_destroy(handle)
            throw NativePlaybackError("Cannot open the selected media")
        }
        player = handle
        self.title = title
    }

    func seek(_ seconds: Double) throws {
        guard let player, mm_ios_player_seek(player, seconds) else { throw NativePlaybackError("Cannot seek the media") }
        pip?.invalidatePlaybackState()
    }

    func setPaused(_ paused: Bool) throws {
        guard let player, mm_ios_player_set_paused(player, paused) else { throw NativePlaybackError("Cannot change playback state") }
        pip?.invalidatePlaybackState()
    }

    func setMovieSamples(_ enabled: Bool) throws {
        guard let player else { throw NativePlaybackError("Open a movie first") }
        guard usingMovieSamples != enabled else { return }
        if enabled {
            let state = try snapshot()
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
        guard let player else { return ["revision": 0, "tracks": []] }
        return try readJSON(mm_ios_player_tracks(player))
    }

    func selectRendition(revision: UInt64, id: UInt32) throws {
        guard let player, mm_ios_player_select_rendition(player, revision, id) else {
            throw NativePlaybackError("The requested rendition is unavailable")
        }
    }

    func selectTrack(revision: UInt64, subtitle: Bool, id: UInt32) throws {
        guard let player, mm_ios_player_select_track(player, revision, subtitle, id) else {
            throw NativePlaybackError("The requested track is unavailable")
        }
    }

    func updateForegroundMask(revision: UInt64, update: String) throws {
        guard !protectedSource, !usingMovieSamples, let player,
              mm_ios_player_update_foreground_mask(player, revision, update) else {
            throw NativePlaybackError("Foreground mask surface unavailable")
        }
    }

    func playbackFilter(revision: UInt64, request: String) throws -> String {
        guard !protectedSource, !usingMovieSamples, let player,
              let reply = mm_ios_playback_filter(player, revision, request) else {
            throw NativePlaybackError("Playback filter unavailable")
        }
        defer { mm_ios_player_free_string(reply) }
        return String(cString: reply)
    }

    func timelinePreview(revision: UInt64, request: String) -> String {
        guard !protectedSource, !usingMovieSamples, let player,
              let reply = mm_ios_timeline_preview(player, revision, request) else { return "empty" }
        defer { mm_ios_player_free_string(reply) }
        return String(cString: reply)
    }

    func setVideoShaders(revision: UInt64, selection: String) throws {
        guard !protectedSource, !usingMovieSamples, let player,
              mm_ios_player_set_video_shaders(player, revision, selection, NSTemporaryDirectory()) else {
            throw NativePlaybackError("Video shader surface unavailable")
        }
    }

    func setPlaybackLevel(revision: UInt64, key: String, value: Double) throws {
        guard let player, mm_ios_player_set_level(player, revision, key, value) else {
            throw NativePlaybackError("Cannot change this playback setting")
        }
    }

    func setTrackDelay(revision: UInt64, subtitle: Bool, milliseconds: Double) throws {
        guard let player, mm_ios_player_track_delay(player, revision, subtitle, milliseconds) else {
            throw NativePlaybackError("Cannot change the playback track delay")
        }
    }

    func selectLibraryVideo(revision: UInt64, url: String) throws {
        guard !protectedSource, !usingMovieSamples, let player,
              mm_ios_player_library_video(player, revision, url) else { throw NativePlaybackError("Video rendition unavailable") }
    }

    func queueMusic(revision: UInt64, url: String, gainDb: Double, sourcePluginId: String) throws {
        guard !protectedSource, !usingMovieSamples, let player,
              mm_ios_player_music_queue(player, revision, url, gainDb, sourcePluginId) else { throw NativePlaybackError("Music queue unavailable") }
    }

    func loadLibraryAudio(revision: UInt64, url: String) throws -> String {
        guard !protectedSource, !usingMovieSamples, let player,
              let ids = mm_ios_player_library_audio(player, revision, url) else { throw NativePlaybackError("Library audio unavailable") }
        defer { mm_ios_player_free_string(ids) }
        return String(cString: ids)
    }

    func loadRemoteSubtitle(revision: UInt64, source: String, title: String, language: String) throws -> UInt32 {
        guard let player else { throw NativePlaybackError("Open a movie first") }
        let id = mm_ios_player_add_remote_subtitle(player, revision, source, title, language)
        guard id != 0 else { throw NativePlaybackError("The requested subtitle is unavailable") }
        return id
    }

    private func seekableDuration(_ state: [String: Any]) -> Double? {
        guard state["seekable"] as? Bool == true, let duration = state["duration"] as? Double,
              duration.isFinite, duration > 0 else { return nil }
        return duration
    }

    func snapshot(statistics: Bool = false) throws -> [String: Any] {
        guard let player else {
            if statistics { return [:] }
            return ["title": NSNull(), "time": 0.0, "duration": 0.0, "paused": true, "ended": false]
        }
        var result = try readJSON(mm_ios_player_snapshot(player, statistics))
        if let message = result["error"] as? String { stop(); throw NativePlaybackError(message) }
        if !statistics {
            if protectedSource || usingMovieSamples { result["playbackFilters"] = [String]() }
            if protectedSource || usingMovieSamples { result["videoShaderAvailable"] = false }
            if protectedSource || usingMovieSamples { result["videoMaskProviders"] = [String]() }
            if let device = surface.metalLayer.device, ProcessInfo.processInfo.physicalMemory > 3 * 1024 * 1024 * 1024 {
                result["videoShaderTier"] = device.name.hasPrefix("Apple M") ? "hq" : "medium"
            } else {
                result["videoShaderTier"] = "fast"
            }
            result["title"] = title
            if let pip {
                let linear = seekableDuration(result) == nil
                if pip.requiresLinearPlayback != linear { pip.requiresLinearPlayback = linear }
            }
            if AVPictureInPictureController.isPictureInPictureSupported() {
                result["pictureInPictureAvailable"] = pip == nil && mm_ios_player_uses_videotoolbox(player)
            }
        }
        return result
    }

    func stop() {
        if let controller = pip {
            controller.delegate = nil
            controller.stopPictureInPicture()
            controller.contentSource = nil
            pip = nil
            finishPiPStart(.failure(NativePlaybackError("Playback closed")))
        }
        if let player { mm_ios_player_destroy(player); self.player = nil }
        if usingMovieSamples { surface.resumeMetal(); usingMovieSamples = false }
        file = nil
        title = nil
        surface.isHidden = true
    }

    func close() {
        let sheet = picker
        sheet?.delegate = nil
        sheet?.presentationController?.delegate = nil
        if selection != nil { finish(.success(())) }
        sheet?.dismiss(animated: false)
        stop()
    }

    /// Side-effect-free state read for AVPictureInPictureSampleBufferPlaybackDelegate query callbacks (H-10).
    private func queryState() -> [String: Any]? {
        guard let player, let result = try? readJSON(mm_ios_player_snapshot(player, false)) else { return nil }
        if result["error"] is String {
            DispatchQueue.main.async { [weak self] in self?.stop() }
            return nil
        }
        return result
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
    func startPictureInPicture(_ completion: @escaping (Result<Void, Error>) -> Void) {
        do {
            let state = try snapshot()
            guard state["pictureInPictureAvailable"] as? Bool == true else {
                throw NativePlaybackError("Picture in Picture is unavailable for this movie")
            }
            try setMovieSamples(true)
            let controller = AVPictureInPictureController(contentSource: surface.pictureInPictureSource(delegate: self))
            controller.requiresLinearPlayback = seekableDuration(state) == nil
            pip = controller
            controller.delegate = self
            pipStart = completion
            pipReady = controller.observe(\.isPictureInPicturePossible, options: [.initial, .new]) { [weak self] controller, _ in
                DispatchQueue.main.async {
                    guard let self, self.pip === controller, self.pipReady != nil, controller.isPictureInPicturePossible else { return }
                    self.pipReady = nil
                    controller.startPictureInPicture()
                }
            }
            let timeout = DispatchWorkItem { [weak self, weak controller] in
                guard let self, let controller, self.pip === controller, self.pipStart != nil else { return }
                self.endPiP(controller, .failure(NativePlaybackError("Picture in Picture did not start")))
            }
            pipTimeout = timeout
            DispatchQueue.main.asyncAfter(deadline: .now() + 8, execute: timeout)
        } catch { completion(.failure(error)) }
    }

    private func finishPiPStart(_ result: Result<Void, Error>) {
        pipReady = nil
        pipTimeout?.cancel()
        pipTimeout = nil
        let callback = pipStart
        pipStart = nil
        callback?(result)
    }

    private func endPiP(_ controller: AVPictureInPictureController, _ result: Result<Void, Error>) {
        guard pip === controller else { return }
        pip = nil
        controller.delegate = nil
        controller.stopPictureInPicture()
        controller.contentSource = nil
        do { try setMovieSamples(false); finishPiPStart(result) }
        catch { finishPiPStart(.failure(error)) }
    }

    func pictureInPictureControllerDidStartPictureInPicture(_ controller: AVPictureInPictureController) {
        if controller === pip { finishPiPStart(.success(())) }
    }

    func pictureInPictureController(_ controller: AVPictureInPictureController, failedToStartPictureInPictureWithError error: Error) {
        endPiP(controller, .failure(error))
    }

    func pictureInPictureControllerDidStopPictureInPicture(_ controller: AVPictureInPictureController) {
        endPiP(controller, .failure(NativePlaybackError("Picture in Picture stopped")))
    }

    func pictureInPictureController(_ controller: AVPictureInPictureController, restoreUserInterfaceForPictureInPictureStopWithCompletionHandler completion: @escaping (Bool) -> Void) {
        completion(surface.window != nil)
    }

    func pictureInPictureController(_ controller: AVPictureInPictureController, setPlaying playing: Bool) {
        if controller === pip { try? setPaused(!playing) }
    }

    func pictureInPictureControllerIsPlaybackPaused(_ controller: AVPictureInPictureController) -> Bool {
        (queryState()?["paused"] as? Bool) ?? true
    }

    func pictureInPictureControllerTimeRangeForPlayback(_ controller: AVPictureInPictureController) -> CMTimeRange {
        guard let duration = queryState()?["duration"] as? Double, duration.isFinite, duration > 0 else { return .invalid }
        return CMTimeRange(start: .zero, duration: CMTime(seconds: duration, preferredTimescale: 1000000))
    }

    func pictureInPictureController(_ controller: AVPictureInPictureController, skipByInterval interval: CMTime,
                                    completion completionHandler: @escaping () -> Void) {
        defer { completionHandler() }
        guard controller === pip, let state = queryState(), let position = state["time"] as? Double,
              let duration = seekableDuration(state), interval.seconds.isFinite else { return }
        try? seek(max(0, min(duration, position + interval.seconds)))
    }

    func pictureInPictureController(_ controller: AVPictureInPictureController, didTransitionToRenderSize size: CMVideoDimensions) {}
}
#endif
