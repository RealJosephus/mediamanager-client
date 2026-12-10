import Darwin
import Foundation
import libarchive

// Solid 7z/RAR may need all preceding members to decode page N. Make one
// sequential pass to bounded private cache files, never to archive-supplied paths.
func unpackComic(in directory: URL, cancelled: () -> Bool) throws -> [[String: String]] {
    guard let archive = archive_read_new() else { throw BookError.invalid }
    defer { archive_read_free(archive) }
    archive_read_support_filter_none(archive)
    archive_read_support_filter_gzip(archive)
    archive_read_support_filter_bzip2(archive)
    archive_read_support_filter_xz(archive)
    archive_read_support_format_tar(archive)
    archive_read_support_format_7zip(archive)
    archive_read_support_format_rar(archive)
    archive_read_support_format_rar5(archive)
    guard archive_read_open_filename(archive, directory.appendingPathComponent("source").path, 65536) == ARCHIVE_OK else { throw BookError.invalid }
    let images: Set<String> = ["jpg", "jpeg", "png", "webp", "gif", "bmp", "avif"]
    var entry: OpaquePointer?, pages = [[String: String]](), seen = Set<String>()
    var count = 0, expanded: Int64 = 0
    var buffer = [UInt8](repeating: 0, count: 65536)
    while !cancelled() {
        let status = archive_read_next_header(archive, &entry)
        if status == ARCHIVE_EOF { return pages }
        count += 1
        guard status == ARCHIVE_OK, count <= 65536, let entry else { throw BookError.invalid }
        guard UInt32(archive_entry_filetype(entry)) == UInt32(S_IFREG), archive_entry_hardlink(entry) == nil else { continue }
        let size = archive_entry_size(entry)
        guard size >= 0, size <= (512 << 20) - expanded else { throw BookError.tooLarge }
        expanded += size
        guard let raw = archive_entry_pathname_utf8(entry) ?? archive_entry_pathname(entry),
              let name = String(validatingUTF8: raw) else { throw BookError.invalid }
        let path = name.replacingOccurrences(of: "\\", with: "/")
        let ext = (path as NSString).pathExtension.lowercased()
        guard images.contains(ext), !path.split(separator: "/").contains(where: { $0 == "__MACOSX" || $0.hasPrefix(".") }) else { continue }
        guard size > 0, size <= 64 << 20, seen.insert(path).inserted else { throw BookError.invalid }
        let filename = "comic-\(count).\(ext)"
        let file = directory.appendingPathComponent(filename)
        guard FileManager.default.createFile(atPath: file.path, contents: nil) else { throw BookError.invalid }
        let output = try FileHandle(forWritingTo: file)
        defer { try? output.close() }
        var written: Int64 = 0
        while !cancelled() {
            let n = buffer.withUnsafeMutableBytes { archive_read_data(archive, $0.baseAddress, $0.count) }
            if n == 0 { break }
            guard n > 0, written + Int64(n) <= size else { throw BookError.invalid }
            try output.write(contentsOf: Data(buffer.prefix(n)))
            written += Int64(n)
        }
        guard written == size else { throw BookError.invalid }
        pages.append(["name": path, "file": filename])
    }
    throw BookError.closed
}
