import AVFoundation
import AVKit
import Metal
import SwiftUI
import WebKit

@main
struct SurfaceHost: App {
    var body: some Scene { WindowGroup { FixtureView().ignoresSafeArea() } }
}

private struct FixtureView: UIViewControllerRepresentable {
    func makeUIViewController(context: Context) -> SurfaceFixture { SurfaceFixture() }
    func updateUIViewController(_ controller: SurfaceFixture, context: Context) {}
}

private final class SurfaceFixture: UIViewController, WKScriptMessageHandler, AVPictureInPictureSampleBufferPlaybackDelegate {
    private let web = WKWebView()
    private var video: PlaybackVideoSurface?
    private var pictureInPicture: AVPictureInPictureController?
    private var clock: CMTimebase?
#if MM_LIBMPV
    private var player: NativePlaybackSession?
    private var retiredSamples: (layer: AVSampleBufferDisplayLayer, clock: CMTimebase)?
#endif

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = .black
        web.isOpaque = false
        web.backgroundColor = .clear
        web.scrollView.backgroundColor = .clear
        web.frame = view.bounds
        web.autoresizingMask = [.flexibleWidth, .flexibleHeight]
        view.addSubview(web)
        video = PlaybackVideoSurface(below: web)
        web.configuration.userContentController.add(self, name: "surface")
        if ProcessInfo.processInfo.arguments.contains("--browser-transfers") {
            web.load(URLRequest(url: URL(string: "http://127.0.0.1:17823/login")!))
            return
        }
        var buttons = "<button>Metal</button> <button>Sample</button> <button>Close</button>"
#if MM_LIBMPV
        let sampleMovie = ProcessInfo.processInfo.arguments.contains("--sample-movie")
        let caches = FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask)[0]
        setenv("MEDIAMANAGER_MPV_LOG", caches.appendingPathComponent(sampleMovie ? "timeline.log" : "movie.log").path, 1)
        buttons += " <button>Seek video</button> <button>Open file</button> <button>Pause video</button> <button>Inspect video</button>"
        if sampleMovie {
            buttons = "<button>Open AVC</button> <button>Open FFV1</button> <button>Movie samples</button> <button>Movie Metal</button> <button>Seek blue</button> <button>Captions on</button> <button>Captions off</button> <button>Play video</button> <button>Pause video</button> <button>Inspect output</button> <button>Close</button>"
        }
        if ProcessInfo.processInfo.arguments.contains("--picture-movie") {
            buttons = "<button>Open FFV1</button> <button>Picture</button> <button>Stale picture</button> <button>Inspect output</button> <button>System exit</button> <button>End picture</button> <button>Close</button>"
        }
        if ProcessInfo.processInfo.arguments.contains("--lease-movie") {
            buttons = "<button>Open lease</button> <button>Movie samples</button> <button>Seek blue</button> <button>Inspect lease</button> <button>Replace lease</button> <button>Close</button>"
        }
        if ProcessInfo.processInfo.arguments.contains("--mask-movie") {
            buttons = "<button>Open portrait</button> <button>Mask on</button> <button>Mask off</button> <button>Seek blue</button> <button>Movie samples</button> <button>Inspect mask</button> <button>Close</button>"
        }
#endif
        web.loadHTMLString("""
            <meta name="viewport" content="width=device-width, initial-scale=1">
            <style>
            body{color:white;background:transparent}section{position:fixed;left:5%;right:5%;bottom:8%}
            nav{display:flex;flex-wrap:wrap;gap:6px}button{font-size:18px;min-height:44px;touch-action:manipulation}
            </style>
            <section><p role="status">Ready</p><nav>\(buttons)</nav></section>
            <script>for(const b of document.querySelectorAll('button'))b.onclick=()=>webkit.messageHandlers.surface.postMessage(b.textContent);
            webkit.messageHandlers.surface.postMessage('Ready')</script>
            """, baseURL: nil)
    }

    private func status(_ text: String) {
        NSLog("Video surface: %@", text)
        web.callAsyncJavaScript("document.querySelector('p').textContent = text", arguments: ["text": text],
                                in: nil, in: .page, completionHandler: nil)
    }

    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        guard let surface = video else { status("Missing surface"); return }
        switch message.body as? String {
        case "Ready":
            if ProcessInfo.processInfo.arguments.contains("--browser-transfers") {
                Task {
                    do {
                        try await exerciseBrowserTransfers(web)
                        status("Browser transfers verified")
                    } catch { status("Transfer failure " + String(describing: error)) }
                }
                return
            }
            let documents = FileManager.default.urls(for: .documentDirectory, in: .userDomainMask)[0]
            do {
#if MM_LIBMPV
                let movie = documents.appendingPathComponent("MediaManager Colors.mkv")
                if !FileManager.default.fileExists(atPath: movie.path), let source = Bundle.main.url(forResource: "movie", withExtension: "mkv") {
                    try FileManager.default.copyItem(at: source, to: movie)
                }
#endif
                try Data("Ready".utf8).write(to: documents.appendingPathComponent("surface-ready"))
            }
            catch { status(error.localizedDescription) }
        case "Metal":
            NSLog("Attaching the Metal movie surface")
            surface.resumeMetal()
            view.layoutIfNeeded()
#if MM_LIBMPV
            if player == nil {
                guard let url = Bundle.main.url(forResource: "movie", withExtension: "mkv") else { status("Missing fixture"); return }
                let session = NativePlaybackSession(surface: surface)
                do { try session.open(url, paused: true); player = session }
                catch { status(error.localizedDescription); return }
            }
#else
            guard let drawable = surface.metalLayer.nextDrawable(), let queue = surface.metalLayer.device?.makeCommandQueue(),
                  let command = queue.makeCommandBuffer() else { status("Missing Metal drawable"); return }
            let pass = MTLRenderPassDescriptor()
            pass.colorAttachments[0].texture = drawable.texture
            pass.colorAttachments[0].loadAction = .clear
            pass.colorAttachments[0].storeAction = .store
            pass.colorAttachments[0].clearColor = MTLClearColorMake(0, 1, 0, 1)
            guard let encoder = command.makeRenderCommandEncoder(descriptor: pass) else { status("Missing Metal encoder"); return }
            encoder.endEncoding()
            command.present(drawable)
            command.commit()
#endif
            let size = surface.metalLayer.drawableSize
            status("Metal \(Int(size.width))x\(Int(size.height))")
        case "Sample":
            presentDecodedFrame(surface)
#if MM_LIBMPV
        case "Open lease", "Replace lease":
            do {
                let session = player ?? NativePlaybackSession(surface: surface)
                player = session
                let replace = message.body as? String == "Replace lease"
                let expires = UInt64(Date().timeIntervalSince1970 * 1000) + (replace ? 3000 : 20000)
                let url = "http://127.0.0.1:17823/lease.mkv"
                try session.openNetwork(url, title: "Short lease", seconds: 0, paused: true, expiresAtMs: expires)
                if replace {
                    try session.openNetwork(url, title: "Replacement", seconds: 5, paused: true, expiresAtMs: 9_007_199_254_740_991)
                    for invalid in [UInt64(1), 9_007_199_254_740_992] {
                        do {
                            try session.openNetwork(url, title: "Expired", seconds: 0, paused: true, expiresAtMs: invalid)
                            status("Invalid deadline replaced a valid grant")
                            return
                        } catch let error as NativePlaybackError where error.message == "expired" { }
                    }
                    DispatchQueue.main.asyncAfter(deadline: .now() + 4) { [weak self] in self?.inspectVideo() }
                } else { status("Opened lease") }
            } catch { status(error.localizedDescription) }
        case "Inspect lease":
            do {
                guard let player, surface.isHidden, !player.usingMovieSamples,
                      surface.sampleLayer.superlayer == nil, surface.sampleLayer.controlTimebase == nil else {
                    status("Retained expired output"); return
                }
                let state = try player.snapshot()
                guard state["networkPlaybackError"] as? String == "expired", state["title"] is NSNull, state["trackRevision"] == nil,
                      let position = state["time"] as? Double, abs(position - 3) < 0.13,
                      state["paused"] as? Bool == true, (try player.tracks()["revision"] as? NSNumber)?.uint64Value == 0,
                      let last = player.stopWithClock(), let revision = last["trackRevision"] as? NSNumber, revision.uint64Value > 0,
                      last["time"] as? Double == position, last["paused"] as? Bool == true, player.stopWithClock() == nil,
                      try player.snapshot()["networkPlaybackError"] == nil else {
                    status("Lost expiry clock"); return
                }
                status("Expired sample output released")
            } catch { status(error.localizedDescription) }
        case "Open portrait":
            guard let url = Bundle.main.url(forResource: "portrait", withExtension: "mp4") else { status("Missing portrait"); return }
            let session = NativePlaybackSession(surface: surface)
            do { try session.open(url, paused: true); player = session; status("Opened portrait") }
            catch { status(error.localizedDescription) }
        case "Inspect mask", "Mask on", "Mask off":
            do {
                guard let player, let url = Bundle.main.url(forResource: "foreground-mask-fixture", withExtension: "json"),
                      let fixture = try JSONSerialization.jsonObject(with: Data(contentsOf: url)) as? [String: Any]
                else { status("Missing mask fixture"); return }
                let state = try player.snapshot()
                let revision = (state["trackRevision"] as? NSNumber)?.uint64Value ?? 0
                let providers = state["videoMaskProviders"] as? [String] ?? []
                if message.body as? String == "Inspect mask" {
                    if player.usingMovieSamples {
                        guard providers.isEmpty else { status("Sample layer offered masking"); return }
                        for key in ["configuration", "scene"] {
                            let data = try JSONSerialization.data(withJSONObject: fixture[key]!)
                            do {
                                try player.updateForegroundMask(revision: revision, update: String(decoding: data, as: UTF8.self))
                                status("Sample layer accepted mask"); return
                            } catch { }
                        }
                        status("Sample layer bypassed masking")
                    } else {
                        let stats = try player.snapshot(statistics: true)
                        status("Mask providers \(providers.count) decoder \(stats["hardwareDecoder"] as? String ?? "none")")
                    }
                } else if message.body as? String == "Mask on" {
                    for key in ["configuration", "scene"] {
                        let data = try JSONSerialization.data(withJSONObject: fixture[key]!)
                        try player.updateForegroundMask(revision: revision, update: String(decoding: data, as: UTF8.self))
                    }
                    status("Mask selected")
                } else {
                    try player.updateForegroundMask(revision: revision, update: #"{"type":"clear"}"#)
                    status("Mask cleared")
                }
            } catch { status(error.localizedDescription) }
        case "Open AVC", "Open FFV1":
            let name = message.body as? String == "Open FFV1" ? "software" : "timeline"
            guard let url = Bundle.main.url(forResource: name, withExtension: "mkv") else { status("Missing sample movie"); return }
            let session = NativePlaybackSession(surface: surface)
            do { try session.open(url, paused: true); player = session; status("Opened " + name) }
            catch { status(error.localizedDescription) }
        case "Movie samples", "Movie Metal":
            do {
                guard let player else { status("Missing player"); return }
                let samples = (message.body as? String) == "Movie samples"
                if !samples && player.usingMovieSamples {
                    guard let clock = surface.sampleLayer.controlTimebase else { status("Missing sample clock"); return }
                    retiredSamples = (surface.sampleLayer, clock)
                }
                try player.setMovieSamples(samples)
                if samples, let old = retiredSamples {
                    retiredSamples = nil
                    guard old.layer !== surface.sampleLayer, old.layer.superlayer == nil, old.layer.controlTimebase == nil,
                          let next = surface.sampleLayer.controlTimebase, next !== old.clock else {
                        status("Reused retiring sample output"); return
                    }
                    status("Replaced sample layer")
                    return
                }
                status(player.usingMovieSamples ? "Using movie samples" : "Using movie Metal")
            } catch { status(error.localizedDescription) }
        case "Picture", "Stale picture", "End picture":
            do {
                guard let player else { status("Missing player"); return }
                let state = try player.snapshot()
                guard let revision = (state["trackRevision"] as? NSNumber)?.uint64Value, revision > 0 else {
                    status("Missing movie revision"); return
                }
                let stale = message.body as? String == "Stale picture"
                let finish = message.body as? String == "End picture"
                let active = state["pictureInPictureActive"] as? Bool == true
                let movie = PictureTimeline(state, live: false)
                let broadcast = PictureTimeline(state, live: true)
                guard movie.range.duration.seconds > 0, movie.range.duration.seconds.isFinite,
                      movie.seekLimit != nil, broadcast.seekLimit == nil, broadcast.range.duration.isPositiveInfinity else {
                    status("Unexpected picture timeline"); return
                }
                if !stale && state["pictureInPictureAvailable"] as? Bool != true {
                    status("Picture unavailable")
                    return
                }
                if !stale && active { pictureInPicture = player.pip }
                player.pictureInPicture(revision: stale ? revision + 1 : revision, exit: active, live: !finish) { [weak self] result in
                    do {
                        try result.get()
                        let next = try player.snapshot()
                        guard (next["trackRevision"] as? NSNumber)?.uint64Value == revision,
                              (next["pictureInPictureActive"] as? Bool) == !active, player.usingMovieSamples == !active else {
                            self?.status("Unexpected picture owner"); return
                        }
                        if finish { try self?.finishPicture(player, revision: revision); return }
                        if let current = player.pip {
                            guard current.requiresLinearPlayback,
                                  player.pictureInPictureControllerTimeRangeForPlayback(current).duration.isPositiveInfinity else {
                                self?.status("Live picture advertised a seek"); return
                            }
                        }
                        self?.status(active ? "Picture restored" : "Picture active")
                    } catch { self?.status(error.localizedDescription) }
                }
                if !stale && active, let retiring = pictureInPicture {
                    // A late start notification must not resolve the exit command.
                    player.pictureInPictureControllerDidStartPictureInPicture(retiring)
                }
            } catch { status(error.localizedDescription) }
        case "System exit":
            do {
                guard let player, let current = player.pip, current.isPictureInPictureActive else {
                    status("Missing active picture"); return
                }
                pictureInPicture = current
                // AVKit starts closing before it issues redundant play and
                // skip callbacks. Both must be inert before DidStop arrives.
                player.pictureInPictureControllerWillStopPictureInPicture(current)
                player.pictureInPictureController(current, setPlaying: true)
                var completed = 0
                player.pictureInPictureController(current, skipByInterval: CMTime(seconds: 3, preferredTimescale: 1000)) { completed += 1 }
                let state = try player.snapshot()
                guard completed == 1, state["paused"] as? Bool == true,
                      state["pictureInPictureAvailable"] as? Bool != true,
                      !player.pictureInPictureControllerTimeRangeForPlayback(current).isValid else {
                    status("Retiring picture accepted transport"); return
                }
                current.stopPictureInPicture()
                waitForSystemReturn(player, attempts: 0)
            } catch { status(error.localizedDescription) }
        case "Seek blue":
            do { try player?.seek(3); status("Sought to blue") } catch { status(error.localizedDescription) }
        case "Captions on", "Captions off":
            do {
                guard let player else { status("Missing player"); return }
                let tracks = try player.tracks()
                guard let revision = (tracks["revision"] as? NSNumber)?.uint64Value,
                      let entries = tracks["tracks"] as? [[String: Any]],
                      let track = entries.first(where: { $0["kind"] as? String == "subtitle" }),
                      let id = (track["id"] as? NSNumber)?.uint32Value else { status("Missing ASS track"); return }
                let enabled = message.body as? String == "Captions on"
                try player.selectTrack(revision: revision, subtitle: true, id: enabled ? id : 0)
                status(enabled ? "Selected ASS" : "Disabled ASS")
            } catch { status(error.localizedDescription) }
        case "Play video":
            do {
                guard let player, let revision = (try player.snapshot()["trackRevision"] as? NSNumber)?.uint64Value else {
                    status("Missing movie revision"); return
                }
                try player.setPlaybackLevel(revision: revision, key: "rate", value: 1.5)
                try player.setPaused(false)
                status("Playing timeline")
            } catch { status(error.localizedDescription) }
        case "Inspect output":
            do {
                guard let player else { status("Missing player"); return }
                let state = try player.snapshot(), stats = try player.snapshot(statistics: true)
                let ready: Bool
                if #available(iOS 17.4, *) {
                    ready = surface.sampleLayer.superlayer != nil && surface.sampleLayer.isReadyForDisplay
                } else {
                    ready = surface.sampleLayer.superlayer != nil && surface.sampleLayer.status == .rendering
                }
                let output = stats["output"] as? String ?? "none", decoder = stats["hardwareDecoder"] as? String ?? "none"
                let position = (state["time"] as? Double ?? 0), paused = state["paused"] as? Bool ?? false
                let clock = surface.sampleLayer.controlTimebase.map { CMTimeGetSeconds(CMTimebaseGetTime($0)) } ?? -1
                let rate = surface.sampleLayer.controlTimebase.map { CMTimebaseGetRate($0) } ?? -1
                let revision = (state["trackRevision"] as? NSNumber)?.uint64Value ?? 0
                status(String(format: "%@ %@ paused %d ready %d position %.3f clock %.3f revision %llu rate %.3f", output, decoder,
                              paused ? 1 : 0, ready ? 1 : 0, position, clock, revision, rate))
            } catch { status(error.localizedDescription) }
        case "Seek video":
            guard let player else { status("Missing player"); return }
            do { try player.seek(2); status("Paused seek") }
            catch { status(error.localizedDescription) }
        case "Open file":
            player?.chooseFile(from: self) { [weak self] result in
                switch result {
                case .success: self?.inspectVideo()
                case .failure(let error): self?.status(error.localizedDescription)
                }
            }
        case "Inspect video":
            inspectVideo()
        case "Pause video":
            do { try player?.setPaused(true); inspectVideo() }
            catch { status(error.localizedDescription) }
#endif
        case "Close":
            pictureInPicture?.contentSource = nil
            pictureInPicture = nil
#if MM_LIBMPV
            player?.stop()
            player = nil
#endif
            surface.detach()
            video = nil
            clock = nil
            let detached = surface.superview == nil && surface.sampleLayer.superlayer == nil && surface.sampleLayer.controlTimebase == nil
            status(detached ? "Detached" : "Retained surface")
            userContentController.removeScriptMessageHandler(forName: "surface")
        default: break
        }
    }

#if MM_LIBMPV
    private func waitForSystemReturn(_ session: NativePlaybackSession, attempts: Int) {
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.1) { [weak self, weak session] in
            guard let self, let session, self.player === session else { return }
            if session.pip != nil && attempts < 75 {
                self.waitForSystemReturn(session, attempts: attempts + 1)
                return
            }
            guard session.pip == nil, !session.usingMovieSamples, let state = try? session.snapshot(),
                  state["paused"] as? Bool == true, let time = state["time"] as? Double, time < 0.25 else {
                self.status("System exit moved the movie"); return
            }
            self.status("System picture restored")
        }
    }

    private func finishPicture(_ player: NativePlaybackSession, revision: UInt64) throws {
        guard let old = pictureInPicture, let current = player.pip, old !== current,
              !current.requiresLinearPlayback, player.pictureInPictureControllerIsPlaybackPaused(current),
              !player.pictureInPictureControllerTimeRangeForPlayback(old).isValid else {
            status("Missing picture transition"); return
        }
        var restored: Bool?, skipped = 0
        player.pictureInPictureControllerWillStopPictureInPicture(old)
        player.pictureInPictureController(old, restoreUserInterfaceForPictureInPictureStopWithCompletionHandler: { restored = $0 })
        player.pictureInPictureController(old, setPlaying: true)
        player.pictureInPictureController(old, skipByInterval: CMTime(seconds: 5, preferredTimescale: 1000)) { skipped += 1 }
        player.pictureInPictureControllerDidStopPictureInPicture(old)
        player.pictureInPictureController(current, failedToStartPictureInPictureWithError: NativePlaybackError("Late start failure"))
        let state = try player.snapshot()
        guard restored == false, skipped == 1, player.pip === current, state["paused"] as? Bool == true,
              let time = state["time"] as? Double, time < 0.25 else { status("Stale callback changed the movie"); return }
        let duration = player.pictureInPictureControllerTimeRangeForPlayback(current).duration.seconds
        guard duration.isFinite, duration > 3 else { status("No finite movie clock"); return }
        player.pictureInPictureController(current, skipByInterval: CMTime(seconds: duration - 2, preferredTimescale: 1000)) { skipped += 1 }
        player.pictureInPictureController(current, setPlaying: true)
        guard skipped == 2, !player.pictureInPictureControllerIsPlaybackPaused(current) else { status("No movie transport"); return }
        status("Awaiting native end")
        // Do not sample mpv again until the native owner has released AVKit.
        DispatchQueue.main.asyncAfter(deadline: .now() + 6) { [weak self, weak player] in
            guard let self, let player, self.player === player else { return }
            guard player.pip == nil, !player.usingMovieSamples, self.video?.sampleLayer.controlTimebase == nil,
                  let last = try? player.snapshot(), last["ended"] as? Bool == true, last["paused"] as? Bool == true,
                  (last["trackRevision"] as? NSNumber)?.uint64Value == revision,
                  let terminal = player.stopWithClock(), terminal["ended"] as? Bool == true,
                  terminal["paused"] as? Bool == true, (terminal["trackRevision"] as? NSNumber)?.uint64Value == revision,
                  let time = terminal["time"] as? Double, abs(time - duration) < 0.3,
                  player.stopWithClock() == nil else {
                self.status("Movie end retained the picture"); return
            }
            self.status("Picture ended")
        }
    }

    private func inspectVideo() {
        guard let player else { status("Missing player"); return }
        do {
            let state = try player.snapshot(), statistics = try player.snapshot(statistics: true)
            let title = state["title"] as? String ?? "", paused = state["paused"] as? Bool ?? false
            let width = statistics["width"] as? Int ?? 0
            status("\(title), paused \(paused), width \(width)")
        } catch { status(error.localizedDescription) }
    }
#endif

    private func presentDecodedFrame(_ surface: PlaybackVideoSurface) {
        guard let url = Bundle.main.url(forResource: "frame", withExtension: "mp4") else { status("Missing fixture"); return }
        guard let sample = MMDecodeFixtureFrame(url.path), let image = CMSampleBufferGetImageBuffer(sample),
              CVPixelBufferGetWidth(image) == 128, CVPixelBufferGetHeight(image) == 72 else { status("Missing VideoToolbox image"); return }
        var playbackClock: CMTimebase?
        guard CMTimebaseCreateWithSourceClock(allocator: kCFAllocatorDefault, sourceClock: CMClockGetHostTimeClock(),
                                               timebaseOut: &playbackClock) == noErr, let playbackClock else { status("Missing clock"); return }
        let timestamp = CMSampleBufferGetPresentationTimeStamp(sample)
        CMTimebaseSetTime(playbackClock, time: timestamp)
        guard surface.present(sample, on: playbackClock) else { status("Renderer rejected the decoded frame"); return }
        clock = playbackClock
        let source = surface.pictureInPictureSource(delegate: self)
        guard source.sampleBufferDisplayLayer === surface.sampleLayer, source.sampleBufferPlaybackDelegate === self else {
            status("Invalid Picture in Picture source"); return
        }
        let supported = AVPictureInPictureController.isPictureInPictureSupported()
        if supported { pictureInPicture = AVPictureInPictureController(contentSource: source) }
        status("Sample \(timestamp.seconds)s, PiP support \(supported)")
    }

    func pictureInPictureController(_ controller: AVPictureInPictureController, setPlaying playing: Bool) {
        if let clock { CMTimebaseSetRate(clock, rate: playing ? 1 : 0) }
    }
    func pictureInPictureControllerIsPlaybackPaused(_ controller: AVPictureInPictureController) -> Bool {
        guard let clock else { return true }
        return CMTimebaseGetRate(clock) == 0
    }
    func pictureInPictureControllerTimeRangeForPlayback(_ controller: AVPictureInPictureController) -> CMTimeRange {
        CMTimeRange(start: .zero, duration: CMTime(value: 1, timescale: 1))
    }
    func pictureInPictureController(_ controller: AVPictureInPictureController, didTransitionToRenderSize size: CMVideoDimensions) {}
    func pictureInPictureController(_ controller: AVPictureInPictureController, skipByInterval interval: CMTime,
                                    completion completionHandler: @escaping () -> Void) { completionHandler() }
}
