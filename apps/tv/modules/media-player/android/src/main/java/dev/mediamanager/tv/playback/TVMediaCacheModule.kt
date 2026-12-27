package dev.mediamanager.tv.playback

import expo.modules.kotlin.Promise
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import java.io.File
import java.util.concurrent.ConcurrentHashMap

class TVMediaCacheModule : Module() {
    private val client = mediaClient(TVNetwork.routes.client(okhttp3.OkHttpClient.Builder()).newBuilder())
    private val active = ConcurrentHashMap<String, MediaDownload>()

    override fun definition() = ModuleDefinition {
        Name("TVMediaCache")
        Events("onDownloadProgress")
        AsyncFunction("download") { id: String, address: String, photo: Boolean, promise: Promise ->
            // Never propagate transport errors containing a signed URL to JS.
            fun failed() = promise.reject("ERR_CACHE_DOWNLOAD", "Download failed", null)
            try {
                require(id.matches(Regex("[a-f0-9]{32}")))
                val cache = checkNotNull(appContext.reactContext).cacheDir.canonicalFile
                val folder = File(cache, if (photo) "mediamanager-photos" else "mediamanager-videos")
                require(folder.canonicalFile == folder && folder.isDirectory)
                val transfer = MediaDownload(client, address, File(folder, ".download-$id"), { bytes, total ->
                    sendEvent("onDownloadProgress", mapOf("id" to id, "bytes" to bytes.toDouble(), "total" to total.toDouble()))
                }) { size ->
                    active.remove(id)
                    if (size == null) failed() else promise.resolve(size.toDouble())
                }
                check(active.putIfAbsent(id, transfer) == null)
                try {
                    transfer.start()
                } catch (error: Exception) {
                    active.remove(id, transfer)
                    throw error
                }
            } catch (_: Exception) {
                failed()
            }
        }
        AsyncFunction("cancel") { id: String -> active[id]?.cancel() }
        OnDestroy { active.values.forEach { it.cancel() } }
    }
}
