import ExpoModulesCore
import UIKit

private final class BookDocument: SharedObject {
    // Processes can be killed without an unmount. Scavenge abandoned sessions
    // once, before the first live document creates its own cache directory.
    private static let root: URL = {
        let caches = FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask)[0]
        let root = caches.appendingPathComponent("mediamanager-reading", isDirectory: true)
        try? FileManager.default.removeItem(at: root)
        return root
    }()
    let directory = BookDocument.root.appendingPathComponent(UUID().uuidString, isDirectory: true)
    let bounds: CGSize
    private var paired = false
    var size: CGSize { CGSize(width: paired ? bounds.width / 2 : bounds.width, height: bounds.height) }
    func configure(_ next: Bool) { paired = next }
    var layout: BookPages?
    private var pdf: CGPDFDocument?
    private let lock = NSLock()
    private var ranges: PDFRanges?
    private var closed = false

    init(width: Double, height: Double) throws {
        guard width.isFinite, height.isFinite, (1...8192).contains(width), (1...8192).contains(height) else { throw BookError.invalid }
        bounds = CGSize(width: width, height: height)
        super.init()
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
    }
    func cancelled() -> Bool { lock.lock(); defer { lock.unlock() }; return closed }
    func cancel() {
        lock.lock(); defer { lock.unlock() }
        closed = true
        ranges?.cancel()
    }
    deinit { cancel(); try? FileManager.default.removeItem(at: directory) }

    func openPDF(_ url: URL) throws -> Int {
        let source = try PDFRanges(url)
        lock.lock()
        if closed { lock.unlock(); source.cancel(); throw BookError.closed }
        ranges = source
        lock.unlock()
        do { return try accept(source.document()) }
        catch {
            source.cancel()
            if source.unsupported { return -1 }
            throw error
        }
    }
    func openLocalPDF() throws -> Int {
        guard let document = CGPDFDocument(directory.appendingPathComponent("source") as CFURL) else { throw BookError.invalid }
        return try accept(document)
    }
    private func accept(_ document: CGPDFDocument) throws -> Int {
        pdf = document
        if document.isEncrypted && !document.isUnlocked { return 0 }
        guard document.numberOfPages > 0, ranges?.failed != true else { throw BookError.invalid }
        return document.numberOfPages
    }
    func unlock(_ password: String) throws -> Int {
        guard let pdf else { throw BookError.invalid }
        guard password.withCString({ pdf.unlockWithPassword($0) }) else { return 0 }
        return try accept(pdf)
    }
    func outline() -> [[String: Any]] {
        guard let pdf, let root = pdf.outline as? [String: Any] else { return [] }
        var entries = [[String: Any]]()
        func visit(_ parent: [String: Any], _ depth: Int) {
            guard depth < 128, let children = parent[kCGPDFOutlineChildren as String] as? [[String: Any]] else { return }
            for item in children {
                guard !cancelled() else { return }
                if let title = item[kCGPDFOutlineTitle as String] as? String,
                   let page = item[kCGPDFOutlineDestination as String] as? NSNumber,
                   (1...pdf.numberOfPages).contains(page.intValue) {
                    entries.append(["label": title, "depth": depth, "target": page.intValue - 1])
                }
                visit(item, depth + 1)
            }
        }
        visit(root, 0)
        return entries
    }
    func paginate(_ json: String) throws -> Int {
        let runs = try JSONDecoder().decode([TextRun].self, from: Data(json.utf8))
        let pages = try BookPages(runs, directory: directory, size: size, cancelled: cancelled)
        layout = pages
        return pages.count
    }
    func render(_ index: Int, image: String?, paper: String?, ink: String?, align: Int) throws -> [String: String] {
        guard !cancelled(), (-1...1).contains(align) else { throw BookError.closed }
        let output = directory.appendingPathComponent("page-" + UUID().uuidString + ".png")
        let colors: PageInk?
        if let paper, let ink { colors = try PageInk(paper: paper, ink: ink) }
        else { colors = nil }
        var text = ""
        if let image {
            guard !image.contains("/"), image.hasPrefix("asset-") || image.hasPrefix("comic-") else { throw BookError.invalid }
            try renderImage(directory.appendingPathComponent(image), size: size, to: output, align: align)
        } else if let pdf {
            guard index >= 0, index < pdf.numberOfPages, let page = pdf.page(at: index + 1) else { throw BookError.invalid }
            try writePage(size, to: output, ink: colors) { context in
                context.translateBy(x: 0, y: size.height)
                context.scaleBy(x: 1, y: -1)
                let transform = page.getDrawingTransform(.cropBox, rect: CGRect(origin: .zero, size: size), rotate: 0, preserveAspectRatio: true)
                let drawn = page.getBoxRect(.cropBox).applying(transform)
                context.translateBy(x: CGFloat(align) * max(0, size.width - drawn.width) / 2, y: 0)
                context.concatenate(transform)
                context.drawPDFPage(page)
            }
            if ranges?.failed == true { throw BookError.invalid }
        } else if let layout {
            text = try layout.render(index, to: output, ink: colors)
        } else { throw BookError.invalid }
        return ["uri": output.absoluteString, "text": text]
    }
}

public final class TVBookFilesModule: Module {
    private let reader = DispatchQueue(label: "dev.mediamanager.tv.book-files", qos: .userInitiated)
    public func definition() -> ModuleDefinition {
        Name("TVBookFiles")
        Class("Document", BookDocument.self) {
            Constructor { (width: Double, height: Double) in try BookDocument(width: width, height: height) }
            Property("directory") { (doc: BookDocument) in doc.directory.absoluteString }
            Function("cancel") { (doc: BookDocument) in doc.cancel() }
            AsyncFunction("unpack") { (doc: BookDocument) in try unpackComic(in: doc.directory, cancelled: doc.cancelled) }.runOnQueue(reader)
            AsyncFunction("openPDF") { (doc: BookDocument, url: URL) in try doc.openPDF(url) }.runOnQueue(reader)
            AsyncFunction("openLocalPDF") { (doc: BookDocument) in try doc.openLocalPDF() }.runOnQueue(reader)
            AsyncFunction("unlock") { (doc: BookDocument, password: String) in try doc.unlock(password) }.runOnQueue(reader)
            AsyncFunction("outline") { (doc: BookDocument) in doc.outline() }.runOnQueue(reader)
            AsyncFunction("configure") { (doc: BookDocument, paired: Bool) in doc.configure(paired) }.runOnQueue(reader)
            AsyncFunction("pageForAnchor") { (doc: BookDocument, anchor: String) in doc.layout?.page(for: anchor) ?? 0 }.runOnQueue(reader)
            AsyncFunction("paginate") { (doc: BookDocument, runs: String) in try doc.paginate(runs) }.runOnQueue(reader)
            AsyncFunction("render") { (doc: BookDocument, index: Int, image: String?, paper: String?, ink: String?, align: Int) in
                try doc.render(index, image: image, paper: paper, ink: ink, align: align)
            }.runOnQueue(reader)
        }
    }
}
