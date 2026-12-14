import CoreText
import ImageIO
import UIKit

enum BookError: Error { case invalid, tooLarge, closed }

struct TextRun: Decodable {
    var anchor: String?
    var text: String?
    var language: String?
    var image: String?
    var bold: Bool?
    var italic: Bool?
    var heading: Int?
}

private enum Leaf {
    case text(CTFramesetter, CFRange, NSAttributedString)
    case image(URL)
}

struct PageInk {
    let inverted: Bool
    let scale: CGColor
    let base: CGColor

    init(paper: String, ink: String) throws {
        func rgb(_ hex: String) throws -> [CGFloat] {
            guard hex.hasPrefix("#"), hex.count == 7, let value = UInt32(hex.dropFirst(), radix: 16) else { throw BookError.invalid }
            return [16, 8, 0].map { CGFloat((value >> $0) & 255) / 255 }
        }
        let background = try rgb(paper), foreground = try rgb(ink)
        let deltas = zip(background, foreground).map { $0.0 - $0.1 }
        guard deltas.allSatisfy({ $0 >= 0 }) || deltas.allSatisfy({ $0 <= 0 }) else { throw BookError.invalid }
        inverted = deltas[0] < 0
        let low = inverted ? background : foreground
        scale = UIColor(red: abs(deltas[0]), green: abs(deltas[1]), blue: abs(deltas[2]), alpha: 1).cgColor
        base = UIColor(red: low[0], green: low[1], blue: low[2], alpha: 1).cgColor
    }

    // Map black and white to the requested endpoints, keeping the antialiased glyph edges.
    func apply(_ context: CGContext, rect: CGRect) {
        if inverted {
            context.setBlendMode(.difference)
            context.setFillColor(UIColor.white.cgColor)
            context.fill(rect)
        }
        context.setBlendMode(.multiply)
        context.setFillColor(scale)
        context.fill(rect)
        context.setBlendMode(.plusLighter)
        context.setFillColor(base)
        context.fill(rect)
    }
}

final class BookPages {
    let size: CGSize
    private let box: CGRect
    private var pages = [Leaf]()
    var count: Int { pages.count }
    private var anchors: [String: Int] = [:]
    func page(for anchor: String) -> Int { min(count - 1, anchors[anchor] ?? 0) }

    init(_ runs: [TextRun], directory: URL, size: CGSize, cancelled: () -> Bool) throws {
        self.size = size
        let margin = min(size.width, size.height) * 0.045
        box = CGRect(origin: .zero, size: size).insetBy(dx: margin, dy: margin)
        let text = NSMutableAttributedString(string: "")
        let paragraph = NSMutableParagraphStyle()
        paragraph.lineSpacing = 4
        paragraph.paragraphSpacing = 8
        let path = CGPath(rect: box, transform: nil)
        var pending: [(name: String, offset: Int)] = []
        func paginate() throws {
            guard text.length > 0 else { return }
            let content = NSAttributedString(attributedString: text)
            let setter = CTFramesetterCreateWithAttributedString(content as CFAttributedString)
            var start = 0, target = 0
            while start < content.length {
                guard !cancelled(), pages.count < 10000 else { throw BookError.tooLarge }
                let frame = CTFramesetterCreateFrame(setter, CFRange(location: start, length: 0), path, nil)
                let range = CTFrameGetVisibleStringRange(frame)
                guard range.length > 0 else { throw BookError.invalid }
                while target < pending.count && pending[target].offset < range.location + range.length {
                    anchors[pending[target].name] = pages.count
                    target += 1
                }
                pages.append(.text(setter, range, content))
                start += range.length
            }
            for anchor in pending.dropFirst(target) { anchors[anchor.name] = pages.count }
            pending.removeAll()
            text.mutableString.setString("")
        }
        for run in runs {
            if let name = run.anchor {
                pending.append((name, text.length))
            } else if let filename = run.image {
                guard !filename.contains("/"), filename.hasPrefix("asset-") else { throw BookError.invalid }
                try paginate()
                for anchor in pending { anchors[anchor.name] = pages.count }
                pending.removeAll()
                pages.append(.image(directory.appendingPathComponent(filename)))
            } else if let value = run.text {
                let base = max(20, min(34, size.height / 23))
                let pointSize = run.heading.map { base * ($0 <= 2 ? 1.5 : 1.2) } ?? base
                let font = UIFont.systemFont(ofSize: pointSize, weight: run.bold == true ? .bold : .regular)
                var descriptor = font.fontDescriptor.withDesign(.serif) ?? font.fontDescriptor
                if run.italic == true {
                    descriptor = descriptor.withSymbolicTraits(descriptor.symbolicTraits.union(.traitItalic))
                        ?? font.fontDescriptor.withSymbolicTraits(font.fontDescriptor.symbolicTraits.union(.traitItalic))
                        ?? descriptor
                }
                var attributes: [NSAttributedString.Key: Any] = [
                    .font: UIFont(descriptor: descriptor, size: pointSize),
                    .foregroundColor: UIColor.black, .paragraphStyle: paragraph
                ]
                if let language = run.language {
                    attributes[NSAttributedString.Key(kCTLanguageAttributeName as String)] = language
                }
                text.append(NSAttributedString(string: value, attributes: attributes))
            }
        }
        try paginate()
        guard !pages.isEmpty else { throw BookError.invalid }
    }

    func render(_ index: Int, to url: URL, ink: PageInk?) throws -> String {
        guard pages.indices.contains(index) else { throw BookError.invalid }
        switch pages[index] {
        case .image(let image):
            try renderImage(image, size: size, to: url)
            return ""
        case .text(let setter, let range, let text):
            try writePage(size, to: url, ink: ink) { context in
                context.translateBy(x: 0, y: size.height)
                context.scaleBy(x: 1, y: -1)
                context.textMatrix = .identity
                CTFrameDraw(CTFramesetterCreateFrame(setter, range, CGPath(rect: box, transform: nil), nil), context)
            }
            return (text.string as NSString).substring(with: NSRange(location: range.location, length: range.length))
        }
    }
}

func writePage(_ size: CGSize, to url: URL, ink: PageInk? = nil, draw: (CGContext) -> Void) throws {
    let format = UIGraphicsImageRendererFormat()
    format.opaque = true
    format.scale = min(2, 1920 / size.width, 1080 / size.height)
    let data = UIGraphicsImageRenderer(size: size, format: format).pngData { canvas in
        UIColor.white.setFill()
        canvas.fill(CGRect(origin: .zero, size: size))
        canvas.cgContext.saveGState()
        draw(canvas.cgContext)
        canvas.cgContext.restoreGState()
        ink?.apply(canvas.cgContext, rect: CGRect(origin: .zero, size: size))
    }
    try data.write(to: url, options: .atomic)
}

func renderImage(_ file: URL, size: CGSize, to url: URL, align: Int = 0) throws {
    guard let source = CGImageSourceCreateWithURL(file as CFURL, nil),
          let cgImage = CGImageSourceCreateThumbnailAtIndex(source, 0, [
              kCGImageSourceCreateThumbnailFromImageAlways: true,
              kCGImageSourceCreateThumbnailWithTransform: true,
              kCGImageSourceThumbnailMaxPixelSize: 1920
          ] as CFDictionary) else { throw BookError.invalid }
    let image = UIImage(cgImage: cgImage)
    let scale = min(size.width / image.size.width, size.height / image.size.height)
    let width = image.size.width * scale, height = image.size.height * scale
    try writePage(size, to: url) { _ in
        image.draw(in: CGRect(x: (size.width - width) * CGFloat(align + 1) / 2, y: (size.height - height) / 2, width: width, height: height))
    }
}
