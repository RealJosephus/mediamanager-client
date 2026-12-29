import AVFoundation
import AVKit
import Metal
import UIKit
import WebKit

@MainActor
final class PlaybackVideoSurface: UIView {
    override class var layerClass: AnyClass { CAMetalLayer.self }

    var metalLayer: CAMetalLayer { layer as! CAMetalLayer }
    private(set) var sampleLayer = AVSampleBufferDisplayLayer()
    private weak var webView: WKWebView?
    private var edges: [NSLayoutConstraint] = []
    private let wasOpaque: Bool
    private let webBackground: UIColor?
    private let scrollBackground: UIColor?

    init?(below web: WKWebView) {
        guard let parent = web.superview, let device = MTLCreateSystemDefaultDevice() else { return nil }
        webView = web
        wasOpaque = web.isOpaque
        webBackground = web.backgroundColor
        scrollBackground = web.scrollView.backgroundColor
        super.init(frame: web.frame)
        metalLayer.device = device
        if #available(iOS 16, *) { metalLayer.wantsExtendedDynamicRangeContent = true }
        sampleLayer.videoGravity = .resizeAspect
        isUserInteractionEnabled = false
        translatesAutoresizingMaskIntoConstraints = false
        web.isOpaque = false
        web.backgroundColor = .clear
        web.scrollView.backgroundColor = .clear
        parent.insertSubview(self, belowSubview: web)
        edges = [
            topAnchor.constraint(equalTo: web.topAnchor), bottomAnchor.constraint(equalTo: web.bottomAnchor),
            leftAnchor.constraint(equalTo: web.leftAnchor), rightAnchor.constraint(equalTo: web.rightAnchor),
        ]
        NSLayoutConstraint.activate(edges)
    }

    func setViewport(_ rect: CGRect?) {
        guard let web = webView else { return }
        let frame = rect ?? web.bounds
        edges[0].constant = frame.minY - web.bounds.minY
        edges[1].constant = frame.maxY - web.bounds.maxY
        edges[2].constant = frame.minX - web.bounds.minX
        edges[3].constant = frame.maxX - web.bounds.maxX
    }

    required init?(coder: NSCoder) { fatalError("Use init(below:)") }

    override func layoutSubviews() {
        super.layoutSubviews()
        guard let screen = window?.screen, !bounds.isEmpty else { return }
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        metalLayer.contentsScale = screen.scale
        let size = CGSize(width: (bounds.width * screen.scale).rounded(), height: (bounds.height * screen.scale).rounded())
        if metalLayer.drawableSize != size { metalLayer.drawableSize = size }
        sampleLayer.frame = bounds
        CATransaction.commit()
    }

    private func clearSamples() {
        if #available(iOS 17, *) {
            sampleLayer.sampleBufferRenderer.flush(removingDisplayedImage: true, completionHandler: nil)
        } else {
            sampleLayer.flushAndRemoveImage()
        }
    }

    @discardableResult
    func present(_ sample: CMSampleBuffer, on clock: CMTimebase) -> Bool {
        guard superview != nil, CMSampleBufferDataIsReady(sample), CMSampleBufferGetImageBuffer(sample) != nil else { return false }
        let queue: any AVQueuedSampleBufferRendering
        if #available(iOS 17, *) {
            let renderer = sampleLayer.sampleBufferRenderer
            if renderer.status == .failed || renderer.requiresFlushToResumeDecoding { renderer.flush() }
            queue = renderer
        } else {
            if sampleLayer.status == .failed || sampleLayer.requiresFlushToResumeDecoding { sampleLayer.flush() }
            queue = sampleLayer
        }
        if sampleLayer.controlTimebase !== clock {
            clearSamples()
            sampleLayer.controlTimebase = clock
        }
        guard queue.isReadyForMoreMediaData else { return false }
        if sampleLayer.superlayer == nil {
            sampleLayer.frame = bounds
            layer.addSublayer(sampleLayer)
        }
        queue.enqueue(sample)
        return true
    }

    func pictureInPictureSource(delegate: AVPictureInPictureSampleBufferPlaybackDelegate) -> AVPictureInPictureController.ContentSource {
        AVPictureInPictureController.ContentSource(sampleBufferDisplayLayer: sampleLayer, playbackDelegate: delegate)
    }

    func attachMovieSamples(at seconds: Double, paused: Bool) -> Bool {
        var clock: CMTimebase?
        guard superview != nil, sampleLayer.superlayer == nil, sampleLayer.controlTimebase == nil,
            CMTimebaseCreateWithSourceClock(allocator: kCFAllocatorDefault,
            sourceClock: CMClockGetHostTimeClock(), timebaseOut: &clock) == noErr, let clock else { return false }
        guard CMTimebaseSetTime(clock, time: CMTime(seconds: seconds, preferredTimescale: 1000000)) == noErr,
              CMTimebaseSetRate(clock, rate: paused ? 0 : 1) == noErr else { return false }
        // The retiring renderer may still be flushing its last image. Never
        // enqueue the next decoder's paused frame into that same queue.
        sampleLayer = AVSampleBufferDisplayLayer()
        sampleLayer.videoGravity = .resizeAspect
        sampleLayer.controlTimebase = clock
        sampleLayer.frame = bounds
        layer.addSublayer(sampleLayer)
        return true
    }

    func resumeMetal() {
        clearSamples()
        sampleLayer.controlTimebase = nil
        sampleLayer.removeFromSuperlayer()
    }

    // The owner stops its renderer and any active PiP session before releasing the layer.
    func detach() {
        resumeMetal()
        webView?.isOpaque = wasOpaque
        webView?.backgroundColor = webBackground
        webView?.scrollView.backgroundColor = scrollBackground
        webView = nil
        removeFromSuperview()
    }
}
