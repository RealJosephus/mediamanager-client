package dev.mediamanager.tv.playback

import okhttp3.Call
import okhttp3.Callback
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import java.io.File
import java.io.IOException
import java.util.concurrent.TimeUnit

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
                check(it.code == 200 && it.header("Content-Range") == null)
                check(it.header("Content-Encoding")?.equals("identity", true) != false)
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
