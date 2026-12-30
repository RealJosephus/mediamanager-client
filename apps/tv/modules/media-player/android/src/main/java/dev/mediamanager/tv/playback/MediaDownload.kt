package dev.mediamanager.tv.playback

import okhttp3.Call
import okhttp3.Callback
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import java.io.File
import java.io.IOException
import java.util.concurrent.TimeUnit

private const val token = """[!#$%&'*+.^_\x60|~A-Za-z0-9-]++"""
private const val parameter = """(?:"(?:[^"\\]++|\\.)*+"|$token)"""
private val mediaType = Regex("""($token/$token)[ \t]*+(?:;[ \t]*+(?:$token[ \t]*+=[ \t]*+$parameter[ \t]*+)?+)*+""")

// OkHttp's single-value accessor returns only the last occurrence. Reject
// ambiguous representations before opening a file or publishing progress.
private fun completeMedia(response: Response): Boolean {
    val headers = response.headers
    if (response.code != 200 || headers["Content-Range"] != null) return false
    if (listOf("Content-Type", "Content-Encoding", "Content-Length").any { headers.values(it).size > 1 }) return false
    if (headers["Content-Encoding"]?.equals("identity", true) == false) return false
    headers["Content-Length"]?.let { field ->
        val length = field.toLongOrNull() ?: return false
        if (length <= 0 || field.any { it !in '0'..'9' } || length != response.body?.contentLength()) return false
    }
    val field = headers["Content-Type"] ?: return true
    val mime = mediaType.matchEntire(field)?.groupValues?.get(1)?.lowercase() ?: return false
    return !mime.startsWith("text/") && !mime.startsWith("multipart/") && !mime.endsWith("json") &&
        !mime.endsWith("xml") && !mime.contains("mpegurl") && mime != "audio/x-scpls"
}

// Keep large responses off the Hermes heap. A pasted address has no account,
// cookie jar or shared network cache, even when it redirects to another CDN.
internal fun mediaClient(builder: OkHttpClient.Builder = OkHttpClient.Builder()): OkHttpClient =
    builder.followSslRedirects(false).readTimeout(60, TimeUnit.SECONDS).addInterceptor { chain ->
        if (!chain.request().url.isHttps) throw IOException("HTTPS required")
        chain.proceed(chain.request())
    }.addNetworkInterceptor { chain ->
        val url = chain.request().url
        if (!url.isHttps || url.username.isNotEmpty() || url.password.isNotEmpty()) throw IOException("Invalid media URL")
        chain.proceed(chain.request())
    }.build()

internal class MediaDownload(
    client: OkHttpClient,
    address: String,
    private val pending: File,
    private val progress: (Long, Long) -> Unit,
    private val complete: (Long?) -> Unit,
) : Callback {
    private val call = client.newCall(Request.Builder().url(address).header("Accept-Encoding", "identity").build())

    fun start() = call.enqueue(this)
    fun cancel() = call.cancel()

    override fun onFailure(call: Call, e: IOException) = complete(null)

    override fun onResponse(call: Call, response: Response) {
        var created = false
        val size = try {
            response.use {
                check(completeMedia(it))
                val body = checkNotNull(it.body)
                val expected = body.contentLength()
                check(expected != 0L && pending.createNewFile())
                created = true
                var written = 0L
                var notified = 0L
                val buffer = ByteArray(64 * 1024)
                val input = body.byteStream()
                pending.outputStream().buffered(buffer.size).use { output ->
                    while (!call.isCanceled()) {
                        val count = input.read(buffer)
                        if (count < 0) break
                        output.write(buffer, 0, count)
                        written += count
                        val now = System.nanoTime()
                        if (notified == 0L || now - notified >= 200_000_000L) {
                            progress(written, expected)
                            notified = now
                        }
                    }
                }
                check(!call.isCanceled() && written > 0 && (expected < 0 || expected == written))
                check(pending.length() == written)
                written
            }
        } catch (_: Exception) {
            if (created) pending.delete()
            null
        }
        complete(size)
    }
}
