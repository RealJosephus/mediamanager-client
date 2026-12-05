#if MM_LIBMPV || SWIFT_PACKAGE
import Foundation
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
        guard mm_ios_player_open(handle, url.path, 0, paused) else {
            mm_ios_player_destroy(handle)
            throw NativePlaybackError("Cannot open the selected media")
        }
        player = handle
        file = next
    }

    func seek(_ seconds: Double) throws {
        guard let player, mm_ios_player_seek(player, seconds) else { throw NativePlaybackError("Cannot seek the media") }
    }

    func setPaused(_ paused: Bool) throws {
        guard let player, mm_ios_player_set_paused(player, paused) else { throw NativePlaybackError("Cannot change playback state") }
    }

    func snapshot(statistics: Bool = false) throws -> [String: Any] {
        guard let player else {
            if statistics { return [:] }
            return ["title": NSNull(), "time": 0.0, "duration": 0.0, "paused": true, "ended": false]
        }
        guard let value = mm_ios_player_snapshot(player, statistics) else { throw NativePlaybackError("Cannot read playback state") }
        defer { mm_ios_player_free_string(value) }
        let data = Data(bytes: value, count: strlen(value))
        guard var result = try JSONSerialization.jsonObject(with: data) as? [String: Any] else {
            throw NativePlaybackError("Invalid playback state")
        }
        if let message = result["error"] as? String { stop(); throw NativePlaybackError(message) }
        if !statistics { result["title"] = file?.url.lastPathComponent }
        return result
    }

    func stop() {
        if let player { mm_ios_player_destroy(player); self.player = nil }
        file = nil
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

    func chooseFile(from host: UIViewController, completion: @escaping (Result<Void, Error>) -> Void) {
        guard selection == nil, host.viewIfLoaded?.window != nil else {
            completion(.failure(NativePlaybackError("The document picker is unavailable")))
            return
        }
        let sheet = UIDocumentPickerViewController(forOpeningContentTypes: [.item], asCopy: false)
        if let directory = file?.url.deletingLastPathComponent(), directory != Bundle.main.bundleURL {
            sheet.directoryURL = directory
        } else {
            sheet.directoryURL = FileManager.default.urls(for: .documentDirectory, in: .userDomainMask).first
        }
        selection = completion
        picker = sheet
        sheet.delegate = self
        host.present(sheet, animated: true)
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
#endif
