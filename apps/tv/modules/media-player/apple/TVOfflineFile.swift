import Darwin
import Foundation

private func storageError(_ message: String) -> NSError {
    NSError(domain: "TVOfflineFile", code: 1, userInfo: [NSLocalizedDescriptionKey: message])
}

func offlineFileSize(_ slot: String, _ id: String, _ limit: Int) throws -> Int {
    guard slot.range(of: #"\A[A-Za-z0-9_-]{1,128}\z"#, options: .regularExpression) != nil,
          id.range(of: #"\A[a-f0-9]{32}\z"#, options: .regularExpression) != nil,
          (0...9007199254740991).contains(limit),
          let cache = FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask).first else {
        throw storageError("Invalid offline file")
    }
    let file = cache.resolvingSymlinksInPath().standardizedFileURL
        .appendingPathComponent("mediamanager-offline/s-\(slot)/\(id).media")
    guard file.resolvingSymlinksInPath().path == file.path else { throw storageError("Invalid offline path") }
    let descriptor = Darwin.open(file.path, (limit == 0 ? O_RDONLY : O_RDWR) | O_NOFOLLOW | O_NONBLOCK)
    if descriptor < 0 {
        if errno == ENOENT { return -1 }
        throw storageError("Cannot access offline file")
    }
    defer { Darwin.close(descriptor) }
    var info = stat()
    guard fstat(descriptor, &info) == 0, (info.st_mode & S_IFMT) == S_IFREG, info.st_nlink == 1 else {
        throw storageError("Cannot inspect offline file")
    }
    if limit > 0 && info.st_size > off_t(limit) {
        guard ftruncate(descriptor, off_t(limit)) == 0, fstat(descriptor, &info) == 0 else {
            throw storageError("Cannot recover offline file")
        }
    }
    return Int(info.st_size)
}
