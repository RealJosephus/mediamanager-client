package dev.mediamanager.playback

import android.content.Context
import android.os.Environment
import android.os.Build
import android.system.Os
import android.system.OsConstants
import android.system.StructStat
import android.os.Handler
import android.os.Looper
import android.util.Base64
import android.webkit.CookieManager
import android.webkit.URLUtil
import android.webkit.WebView
import java.io.File
import java.io.FileDescriptor
import java.net.HttpURLConnection
import java.net.URL
import java.security.MessageDigest
import java.util.UUID
import java.util.concurrent.Executors
import java.util.concurrent.FutureTask
import java.util.concurrent.TimeUnit
import org.json.JSONArray
import org.json.JSONObject

/** The system download listener supplies the response metadata. Never expose
 * filesystem names or a general native message interface to the document. */
internal class WebTransfers(host: Context, key: String, private val profile: String,
                            private val canDownload: (String) -> Boolean) {
    companion object {
        private val formats = setOf("mp4", "mkv", "mov", "m4v", "webm", "avi", "ts", "m2ts", "mpeg", "mpg",
            "flv", "mp3", "aac", "flac", "m4a", "ogg", "oga", "opus", "wav", "aiff", "alac", "wma")
        private val books = setOf("epub", "pdf", "cbz", "cbr", "cb7", "cbt")
        fun readable(file: File) = file.extension.lowercase() in books
        fun playable(file: File) = file.extension.lowercase() in formats

        fun revision(file: File, stat: StructStat = Os.lstat(file.path)): String {
            check(OsConstants.S_ISREG(stat.st_mode))
            val times = if (Build.VERSION.SDK_INT >= 27) {
                "${stat.st_mtim.tv_nsec}:${stat.st_ctim.tv_nsec}"
            } else file.lastModified().toString()
            val key = "${stat.st_dev}:${stat.st_ino}:${stat.st_size}:${stat.st_mtime}:${stat.st_ctime}:$times:${file.name}"
            return MessageDigest.getInstance("SHA-256").digest(key.toByteArray()).joinToString("") { "%02x".format(it) }
        }
    }

    private val root = File(host.getExternalFilesDir(Environment.DIRECTORY_DOWNLOADS) ?: host.filesDir, "Web/$key")
    private val main = Handler(Looper.getMainLooper())
    private val worker = Executors.newFixedThreadPool(2)
    private val entries = linkedMapOf<String, Transfer>()
    private val lifecycle = Any()
    @Volatile private var closed = false

    private fun directoryOwned(folder: File): Boolean = runCatching {
        folder.parentFile == root && listOf(requireNotNull(root.parentFile), root, folder).all {
            OsConstants.S_ISDIR(Os.lstat(it.path).st_mode)
        }
    }.getOrDefault(false)

    private inner class Transfer(val publicUrl: String, val name: String, val mime: String, val length: Long) {
        val id = UUID.randomUUID().toString().replace("-", "")
        val directory = File(root, id)
        val pending = File(directory, "incoming.part")
        @Volatile var status = "downloading"
        @Volatile var connection: HttpURLConnection? = null
        @Volatile var received = 0L
        var page: WebView? = null
        private var identity: StructStat? = null

        fun prepare(): Boolean {
            if (!directory.mkdirs() || !directoryOwned(directory)) return false
            return runCatching {
                check(pending.createNewFile())
                identity = Os.lstat(pending.path)
                true
            }.getOrDefault(false)
        }

        private fun sameFile(current: StructStat) = OsConstants.S_ISREG(current.st_mode) &&
            current.st_dev == identity?.st_dev && current.st_ino == identity?.st_ino

        // A queued chunk must never re-create a file removed by profile retirement.
        private inline fun append(write: (FileDescriptor) -> Unit) {
            check(!closed && status == "downloading" && directoryOwned(directory))
            val fd = Os.open(pending.path, OsConstants.O_APPEND or OsConstants.O_WRONLY or OsConstants.O_NOFOLLOW, 0)
            try {
                check(sameFile(Os.fstat(fd)))
                write(fd)
            } finally { Os.close(fd) }
        }

        private fun writeAll(fd: FileDescriptor, bytes: ByteArray, length: Int) {
            var offset = 0
            while (offset < length) {
                check(!closed && status == "downloading")
                val count = Os.write(fd, bytes, offset, length - offset)
                check(count > 0)
                received += count
                offset += count
            }
        }

        fun snapshot() = JSONObject().apply {
            put("id", id)
            put("profileId", profile)
            put("fileName", name)
            put("url", publicUrl)
            put("mimeType", mime)
            put("receivedBytes", received)
            if (length >= 0) put("totalBytes", length)
            put("status", status)
            put("readableInClient", status == "completed" && readable(File(name)))
            put("playableInClient", status == "completed" && playable(File(name)))
        }

        fun finish(ok: Boolean): Unit = synchronized(lifecycle) {
            if (status != "downloading") return@synchronized
            val destination = File(directory, name)
            val owned = directoryOwned(directory) && runCatching { sameFile(Os.lstat(pending.path)) }.getOrDefault(false)
            if (ok && !closed && owned && pending.length() == received && !destination.exists() && pending.renameTo(destination)) {
                status = "completed"
            } else {
                if (owned) {
                    pending.delete()
                    directory.delete()
                }
                status = "failed"
                main.post {
                    page?.evaluateJavascript("delete window['__transfer_$id']", null)
                    page = null
                }
            }
            Unit
        }

        // Serialize cookie access with the main-thread removal of the originating
        // WebView profile. A late HTTP response must not repopulate its store.
        private fun <T> withProfile(address: String, operation: () -> T): T {
            val task = FutureTask<T> {
                check(!closed && status == "downloading" && canDownload(address))
                operation()
            }
            check(main.post(task))
            try { return task.get(15, TimeUnit.SECONDS) }
            finally { task.cancel(false) }
        }

        fun fetch(address: String, cookies: CookieManager, agent: String, referer: String?) {
            try {
                var url = URL(address)
                for (redirect in 0..10) {
                    check(!closed && WebStage.allowed(url.toString()) && canDownload(url.toString()))
                    val http = url.openConnection() as HttpURLConnection
                    connection = http
                    try {
                        http.instanceFollowRedirects = false
                        http.connectTimeout = 15000
                        http.readTimeout = 60000
                        http.setRequestProperty("User-Agent", agent)
                        http.setRequestProperty("Accept-Encoding", "identity")
                        if (referer != null) {
                            val origin = URL(referer)
                            if (url.protocol == origin.protocol && url.authority == origin.authority) {
                                http.setRequestProperty("Referer", referer.substringBefore('#'))
                            }
                        }
                        val target = url.toString()
                        withProfile(target) { cookies.getCookie(target) }?.let { http.setRequestProperty("Cookie", it) }
                        check(!closed && status == "downloading")
                        val code = http.responseCode
                        val updates = http.headerFields.entries.filter { it.key.equals("Set-Cookie", true) }.flatMap { it.value }
                        withProfile(target) {
                            updates.forEach { cookies.setCookie(target, it) }
                        }
                        if (code in listOf(301, 302, 303, 307, 308)) {
                            val next = URL(url, requireNotNull(http.getHeaderField("Location")))
                            check(url.protocol != "https" || next.protocol == "https")
                            url = next
                            continue
                        }
                        check(code == 200)
                        val size = http.getHeaderField("Content-Length")?.toLong()?.also { check(it >= 0) }
                        append { fd ->
                            http.inputStream.use { input ->
                                val buffer = ByteArray(64 * 1024)
                                while (!closed && status == "downloading") {
                                    val count = input.read(buffer)
                                    if (count < 0) break
                                    writeAll(fd, buffer, count)
                                }
                            }
                        }
                        finish(!closed && (size == null || size == received))
                        return
                    } finally {
                        http.disconnect()
                        connection = null
                    }
                }
                finish(false)
            } catch (_: Exception) { finish(false) }
        }

        // Read one bounded chunk per native acknowledgement. The page owns its
        // Blob, and the closure returns bytes only through evaluateJavascript.
        fun blob(view: WebView, address: String) {
            page = view
            val slot = JSONObject.quote("__transfer_" + id)
            val source = JSONObject.quote(address)
            view.evaluateJavascript("""
                (() => {
                  const value = { next: null, done: false, error: false };
                  let acknowledge;
                  Object.defineProperty(window, $slot, {configurable: true, value: () => {
                    if (value.error) return 'error';
                    if (value.next !== null) {
                      const chunk = value.next; value.next = null; acknowledge(); return chunk;
                    }
                    return value.done ? 'done' : 'wait';
                  }});
                  fetch($source).then(async response => {
                    const blob = await response.blob();
                    for (let offset = 0; offset < blob.size; offset += 65536) {
                      const part = new Uint8Array(await blob.slice(offset, offset + 65536).arrayBuffer());
                      let binary = '';
                      for (let i=0; i<part.length; i+=8192) binary += String.fromCharCode(...part.subarray(i,i+8192));
                      await new Promise(resolve => { acknowledge = resolve; value.next = btoa(binary); });
                    }
                    value.done = true;
                  }).catch(() => { value.error = true; });
                  return true;
                })()
            """.trimIndent()) { started ->
                if (started == "true") nextChunk(view, slot, 0) else finish(false)
            }
        }

        private fun nextChunk(view: WebView, slot: String, waits: Int) {
            if (closed || status != "downloading" || page !== view) return
            view.evaluateJavascript("window[$slot]?.()") { reply ->
                if (closed || status != "downloading" || page !== view) return@evaluateJavascript
                val chunk = runCatching { JSONArray("[$reply]").getString(0) }.getOrNull()
                when {
                    chunk == "wait" && waits < 1500 -> main.postDelayed({ nextChunk(view, slot, waits + 1) }, 20)
                    chunk == "done" -> {
                        view.evaluateJavascript("delete window[$slot]", null)
                        page = null
                        worker.execute { finish(length <= 0 || length == received) }
                    }
                    chunk == null || chunk.length !in 4..87384 || chunk in setOf("error", "wait", "null") -> finish(false)
                    else -> worker.execute {
                        try {
                            val bytes = Base64.decode(chunk, Base64.NO_WRAP)
                            check(!closed && status == "downloading" && bytes.size in 1..65536)
                            append { fd -> writeAll(fd, bytes, bytes.size) }
                            main.post { nextChunk(view, slot, 0) }
                        } catch (_: Exception) { finish(false) }
                    }
                }
            }
        }
    }

    fun start(view: WebView, cookies: CookieManager, address: String, agent: String?, disposition: String?, mime: String?, size: Long) {
        if (closed || !WebStage.allowed(address.removePrefix("blob:")) || !canDownload(address)) return
        val guessed = URLUtil.guessFileName(address, disposition, mime)
        val name = File(guessed).name.filterNot { it.isISOControl() || it == '\\' }.trim('.', ' ')
            .takeIf { it.isNotEmpty() && it.toByteArray().size <= 240 && !it.equals("incoming.part", true) } ?: "download"
        val item = Transfer(address.substringBefore('?').substringBefore('#'), name, mime ?: "application/octet-stream", size)
        entries[item.id] = item
        if (!item.prepare()) { item.finish(false); return }
        if (address.startsWith("blob:")) item.blob(view, address)
        else {
            val userAgent = agent ?: view.settings.userAgentString
            val referer = view.url?.takeIf { WebStage.allowed(it) }
            worker.execute { item.fetch(address, cookies, userAgent, referer) }
        }
    }

    fun detach(view: WebView) {
        for (item in entries.values.filter { it.page === view }) { item.page = null; item.finish(false) }
    }

    fun items() = JSONArray(entries.values.map { it.snapshot() })

    fun resolve(id: String): File {
        require(WebStage.token.matches(id))
        val directory = File(root, id)
        check(directoryOwned(directory))
        val file = requireNotNull(directory.listFiles()?.singleOrNull())
        check(file.isFile && file.name != "incoming.part" && file.canonicalFile == File(directory.canonicalFile, file.name))
        return file
    }

    fun forget(id: String) {
        check(entries[id]?.status != "downloading")
        entries.remove(id)
    }

    fun selected(id: String, expected: String): File {
        val file = resolve(id)
        check(revision(file) == expected)
        return file
    }

    fun delete(id: String, expected: String) {
        check(entries[id]?.status != "downloading")
        val file = selected(id, expected)
        check(file.delete())
        file.parentFile?.delete()
        forget(id)
    }

    fun shutdown() {
        synchronized(lifecycle) { closed = true }
        for (item in entries.values) {
            item.page = null
            runCatching { item.connection?.disconnect() }
            item.finish(false)
        }
        worker.shutdownNow()
        entries.clear()
    }
}
