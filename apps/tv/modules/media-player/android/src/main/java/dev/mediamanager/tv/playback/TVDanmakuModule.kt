package dev.mediamanager.tv.playback

import android.net.Uri
import android.util.Base64
import androidx.annotation.Keep
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import expo.modules.kotlin.sharedobjects.SharedObject
import java.io.File
import java.security.MessageDigest

@Keep
class CommentRuntime(program: String) : SharedObject() {
    companion object { init { System.loadLibrary("tvdanmaku") } }
    private external fun create(code: ByteArray): Long
    private external fun dispatch(handle: Long, message: ByteArray): ByteArray
    private external fun destroy(handle: Long)
    private var handle = create(Base64.decode(program, Base64.DEFAULT))

    @Synchronized fun exchange(message: String): String {
        check(handle != 0L)
        return dispatch(handle, message.toByteArray()).decodeToString()
    }

    @Synchronized override fun sharedObjectDidRelease() {
        destroy(handle)
        handle = 0
    }
}

class TVDanmakuModule : Module() {
    override fun definition() = ModuleDefinition {
        Name("TVDanmaku")
        Class("Runtime", CommentRuntime::class) {
            Constructor { program: String -> CommentRuntime(program) }
            StaticAsyncFunction("open") { program: String -> CommentRuntime(program) }
            AsyncFunction("exchange") { vm: CommentRuntime, message: String -> vm.exchange(message) }
        }
        AsyncFunction("localFingerprint") { address: String ->
            val uri = Uri.parse(address)
            val directory = File(requireNotNull(appContext.reactContext).cacheDir, "mediamanager-videos").canonicalFile
            val file = File(requireNotNull(uri.path)).canonicalFile
            require(uri.scheme == "file" && file.parentFile == directory && file.isFile)
            val hash = MessageDigest.getInstance("MD5")
            file.inputStream().use { input ->
                val buffer = ByteArray(64 * 1024)
                var remaining = 16 * 1024 * 1024
                while (remaining > 0) {
                    val read = input.read(buffer, 0, minOf(buffer.size, remaining))
                    if (read < 0) break
                    hash.update(buffer, 0, read)
                    remaining -= read
                }
            }
            mapOf("prefixMd5" to hash.digest().joinToString("") { "%02x".format(it) }, "fileSizeBytes" to file.length())
        }
    }
}
