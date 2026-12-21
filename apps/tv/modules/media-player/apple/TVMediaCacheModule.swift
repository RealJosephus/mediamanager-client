import ExpoModulesCore
import Foundation

public final class TVMediaCacheModule: Module {
    private let lock = NSLock()
    private var active: [String: URLSessionDownloadTask] = [:]

    private func remove(_ id: String) {
        lock.lock()
        active[id] = nil
        lock.unlock()
    }

    public func definition() -> ModuleDefinition {
        Name("TVMediaCache")
        Events("onDownloadProgress")
        AsyncFunction("download") { (id: String, address: String, photo: Bool, promise: Promise) in
            func failed() { promise.reject("ERR_CACHE_DOWNLOAD", "Download failed") }
            let files = FileManager.default
            guard id.count == 32 && id.allSatisfy({ "0123456789abcdef".contains($0) }),
                  let url = URL(string: address),
                  let cache = files.urls(for: .cachesDirectory, in: .userDomainMask).first else { failed(); return }
            let folder = cache.resolvingSymlinksInPath().standardizedFileURL
                .appendingPathComponent(photo ? "mediamanager-photos" : "mediamanager-videos", isDirectory: true)
            guard folder.resolvingSymlinksInPath().standardizedFileURL.path == folder.path else { failed(); return }
            let transfer = MediaDownload(pending: folder.appendingPathComponent(".download-" + id), progress: { [weak self] bytes, total in
                self?.sendEvent("onDownloadProgress", ["id": id, "bytes": Double(bytes), "total": Double(total)])
            }, complete: { [weak self] size in
                self?.remove(id)
                guard let size else { failed(); return }
                promise.resolve(Double(size))
            })
            self.lock.lock()
            defer { self.lock.unlock() }
            guard self.active[id] == nil, let task = transfer.task(for: url) else { failed(); return }
            self.active[id] = task
            task.resume()
        }
        AsyncFunction("cancel") { (id: String) in
            self.lock.lock()
            let task = self.active[id]
            self.lock.unlock()
            task?.cancel()
        }
        OnDestroy {
            self.lock.lock()
            let tasks = Array(self.active.values)
            self.lock.unlock()
            tasks.forEach { $0.cancel() }
        }
    }
}
