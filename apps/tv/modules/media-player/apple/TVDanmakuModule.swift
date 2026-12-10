import CryptoKit
import ExpoModulesCore
import Foundation

private final class CommentRuntime: SharedObject {
    let vm: TVDanmakuVM
    init(_ program: String) throws {
        guard let data = Data(base64Encoded: program) else { throw CocoaError(.fileReadCorruptFile) }
        vm = try TVDanmakuVM(program: data)
        super.init()
    }
}

public final class TVDanmakuModule: Module {
    private let queue = DispatchQueue(label: "dev.mediamanager.tv.comments")
    public func definition() -> ModuleDefinition {
        Name("TVDanmaku")
        Class("Runtime", CommentRuntime.self) {
            StaticAsyncFunction("open") { (program: String) in try CommentRuntime(program) }.runOnQueue(queue)
            AsyncFunction("exchange") { (runtime: CommentRuntime, message: String) in
                try runtime.vm.exchange(message)
            }.runOnQueue(queue)
        }
        AsyncFunction("localFingerprint") { (address: String) -> [String: Any] in
            let files = FileManager.default
            let directory = files.urls(for: .cachesDirectory, in: .userDomainMask)[0]
                .appendingPathComponent("mediamanager-videos").resolvingSymlinksInPath().standardizedFileURL
            guard let url = URL(string: address), url.isFileURL,
                  url.resolvingSymlinksInPath().standardizedFileURL.deletingLastPathComponent().path == directory.path
                else { throw CocoaError(.fileReadNoPermission) }
            let input = try FileHandle(forReadingFrom: url)
            defer { try? input.close() }
            let size = try input.seekToEnd()
            try input.seek(toOffset: 0)
            var remaining = 16 * 1024 * 1024, hash = Insecure.MD5()
            while remaining > 0, let data = try input.read(upToCount: min(remaining, 64 * 1024)), !data.isEmpty {
                hash.update(data: data)
                remaining -= data.count
            }
            return ["prefixMd5": hash.finalize().map { String(format: "%02x", $0) }.joined(), "fileSizeBytes": size]
        }
    }
}
