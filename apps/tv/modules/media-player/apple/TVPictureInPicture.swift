import AVFoundation
import AVKit
import ExpoModulesCore
import PlaybackBridge
import UIKit

// Keep the layer and its clock alive until mpv has left avsamplebuffer. AVKit
// can query the playback delegate during teardown, so it only reads cached state.
@MainActor
final class TVPictureInPicture: NSObject, AVPictureInPictureControllerDelegate, AVPictureInPictureSampleBufferPlaybackDelegate {
    let layer = AVSampleBufferDisplayLayer()
    let revision: Int
    private weak var view: TVPlaybackView?
    private let live: Bool
    private var state: [String: Any]
    private var controller: AVPictureInPictureController?
    private var ready: NSKeyValueObservation?
    private var startup: Promise?
    private var exit: Promise?
    private var timeout: DispatchWorkItem?
    private var expiry: DispatchWorkItem?
    private var tick: DispatchWorkItem?
    private var restoring = false
    private var deadline: UInt64?
    private(set) var started = false

    init(view: TVPlaybackView, revision: Int, live: Bool, state: [String: Any], promise: Promise) {
        self.view = view
        self.revision = revision
        self.live = live
        self.state = state
        self.startup = promise
    }

    private var paused: Bool { state["paused"] as? Bool != false || state["ended"] as? Bool == true }
    private var duration: Double? {
        guard !live, let seconds = state["duration"] as? Double, seconds.isFinite, seconds > 0 else { return nil }
        return seconds
    }
    private var linear: Bool { duration == nil || state["seekable"] as? Bool != true }
    var expired: Bool {
        guard let deadline else { return false }
        return Date().timeIntervalSince1970 * 1000 >= Double(deadline)
    }

    func start(on player: OpaquePointer, in picture: UIView, expiresAtMs: Double) -> Bool {
        guard let end = UInt64(exactly: expiresAtMs) else { return false }
        deadline = end == 0 ? nil : end
        guard !expired else { return false }
        let session = AVAudioSession.sharedInstance()
        do {
            try session.setCategory(.playback, mode: .moviePlayback)
            try session.setActive(true)
        } catch { return false }
        var clock: CMTimebase?
        guard CMTimebaseCreateWithSourceClock(allocator: kCFAllocatorDefault,
              sourceClock: CMClockGetHostTimeClock(), timebaseOut: &clock) == noErr, let clock else { return false }
        CMTimebaseSetTime(clock, time: CMTime(seconds: state["time"] as? Double ?? 0, preferredTimescale: 1000000))
        CMTimebaseSetRate(clock, rate: paused ? 0 : 1)
        layer.controlTimebase = clock
        layer.videoGravity = .resizeAspect
        layer.frame = picture.bounds
        picture.layer.addSublayer(layer)
        guard mm_ios_player_set_sample_output(player, Unmanaged.passUnretained(layer).toOpaque()) else { return false }

        let source = AVPictureInPictureController.ContentSource(sampleBufferDisplayLayer: layer, playbackDelegate: self)
        let controller = AVPictureInPictureController(contentSource: source)
        self.controller = controller
        controller.requiresLinearPlayback = linear
        controller.delegate = self
        ready = controller.observe(\.isPictureInPicturePossible, options: [.initial, .new]) { [weak self] controller, _ in
            DispatchQueue.main.async {
                guard let self, self.controller === controller, self.ready != nil, controller.isPictureInPicturePossible,
                      self.view?.refreshPicture(self) == true else { return }
                self.ready = nil
                controller.startPictureInPicture()
            }
        }
        let timeout = DispatchWorkItem { [weak self] in
            guard let self, self.startup != nil else { return }
            self.view?.finishPicture(self)
        }
        self.timeout = timeout
        DispatchQueue.main.asyncAfter(deadline: .now() + 8, execute: timeout)
        if let deadline {
            // React timers may be suspended while the system owns the picture.
            let expiry = DispatchWorkItem { [weak self] in
                guard let self else { return }
                self.view?.finishPicture(self, close: true)
            }
            self.expiry = expiry
            let end = timespec(tv_sec: Int(deadline / 1000), tv_nsec: Int(deadline % 1000) * 1_000_000)
            DispatchQueue.main.asyncAfter(wallDeadline: DispatchWallTime(timespec: end), execute: expiry)
        }
        return true
    }

    func update(_ next: [String: Any]) {
        let previous = (paused, duration, linear)
        state = next
        if previous.2 != linear { controller?.requiresLinearPlayback = linear }
        if previous.0 != paused || previous.1 != duration { controller?.invalidatePlaybackState() }
    }

    func stop(_ promise: Promise) {
        guard let controller, started, exit == nil else {
            promise.reject("ERR_TV_PIP", "The picture is not ready to restore")
            return
        }
        restoring = true
        exit = promise
        let timeout = DispatchWorkItem { [weak self] in
            guard let self, self.exit != nil else { return }
            self.view?.finishPicture(self)
        }
        self.timeout = timeout
        DispatchQueue.main.asyncAfter(deadline: .now() + 8, execute: timeout)
        controller.stopPictureInPicture()
    }

    func disconnect(restored: Bool = false) {
        ready = nil
        timeout?.cancel()
        expiry?.cancel()
        tick?.cancel()
        controller?.delegate = nil
        controller?.stopPictureInPicture()
        controller?.contentSource = nil
        controller = nil
        if #available(tvOS 17, *) {
            layer.sampleBufferRenderer.flush(removingDisplayedImage: true, completionHandler: nil)
        } else {
            layer.flushAndRemoveImage()
        }
        layer.controlTimebase = nil
        layer.removeFromSuperlayer()
        startup?.reject("ERR_TV_PIP", "Picture in Picture did not start")
        startup = nil
        if restored { exit?.resolve() }
        else { exit?.reject("ERR_TV_PIP", "Cannot restore the movie output") }
        exit = nil
        view = nil
    }

    private func refresh() {
        tick?.cancel()
        guard controller != nil, started, !restoring, view?.refreshPicture(self) == true else { return }
        let tick = DispatchWorkItem { [weak self] in self?.refresh() }
        self.tick = tick
        DispatchQueue.main.asyncAfter(deadline: .now() + 1, execute: tick)
    }

    func pictureInPictureControllerDidStartPictureInPicture(_ controller: AVPictureInPictureController) {
        guard controller === self.controller, startup != nil, !restoring, view?.refreshPicture(self) == true else { return }
        started = true
        timeout?.cancel()
        startup?.resolve()
        startup = nil
        refresh()
    }

    func pictureInPictureController(_ controller: AVPictureInPictureController, failedToStartPictureInPictureWithError error: Error) {
        if controller === self.controller, startup != nil { view?.finishPicture(self) }
    }

    func pictureInPictureControllerDidStopPictureInPicture(_ controller: AVPictureInPictureController) {
        guard controller === self.controller else { return }
        timeout?.cancel()
        let close = started && !restoring && UIApplication.shared.applicationState != .active
        restoring = true
        tick?.cancel()
        view?.finishPicture(self, close: close)
    }

    func pictureInPictureController(_ controller: AVPictureInPictureController,
                                    restoreUserInterfaceForPictureInPictureStopWithCompletionHandler completion: @escaping (Bool) -> Void) {
        guard controller === self.controller else { completion(false); return }
        restoring = view?.window != nil
        completion(restoring)
    }

    func pictureInPictureController(_ controller: AVPictureInPictureController, setPlaying playing: Bool) {
        // A system command can arrive after EOF, before the next tick.
        // Only an explicit transport action can replay a finished movie.
        guard controller === self.controller, started, !restoring else { return }
        view?.setPicturePaused(!playing, session: self)
        refresh()
    }

    func pictureInPictureControllerIsPlaybackPaused(_ controller: AVPictureInPictureController) -> Bool {
        controller !== self.controller || paused
    }

    func pictureInPictureControllerTimeRangeForPlayback(_ controller: AVPictureInPictureController) -> CMTimeRange {
        guard controller === self.controller else { return .invalid }
        if live { return CMTimeRange(start: .zero, duration: .positiveInfinity) }
        guard let duration else { return .invalid }
        return CMTimeRange(start: .zero, duration: CMTime(seconds: duration, preferredTimescale: 1000000))
    }

    func pictureInPictureController(_ controller: AVPictureInPictureController, skipByInterval interval: CMTime,
                                    completion completionHandler: @escaping () -> Void) {
        defer { completionHandler() }
        guard controller === self.controller, started, !restoring, view?.refreshPicture(self) == true,
              !linear, let duration, interval.seconds.isFinite,
              let time = state["time"] as? Double, time.isFinite else { return }
        _ = try? view?.seekTrack(revision: revision, seconds: max(0, min(duration, time + interval.seconds)))
        refresh()
    }

    func pictureInPictureController(_ controller: AVPictureInPictureController, didTransitionToRenderSize size: CMVideoDimensions) {}
}
