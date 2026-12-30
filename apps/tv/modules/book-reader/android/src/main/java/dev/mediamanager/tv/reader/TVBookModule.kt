package dev.mediamanager.tv.reader

import android.annotation.SuppressLint
import android.content.Context
import android.webkit.JavascriptInterface
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.FrameLayout
import expo.modules.kotlin.AppContext
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import expo.modules.kotlin.viewevent.EventDispatcher
import expo.modules.kotlin.views.ExpoView
import okhttp3.HttpUrl
import okhttp3.HttpUrl.Companion.toHttpUrl
import com.facebook.react.modules.network.OkHttpClientProvider
import okhttp3.CookieJar
import okhttp3.Request
import org.json.JSONObject
import java.io.ByteArrayInputStream

private const val origin = "https://tv-reader.invalid"
private fun denied() = WebResourceResponse("text/plain", "utf-8", 403, "Unavailable", emptyMap(), ByteArrayInputStream(byteArrayOf()))

@SuppressLint("SetJavaScriptEnabled")
class TVBookView(context: Context, appContext: AppContext) : ExpoView(context, appContext) {
    override val shouldUseAndroidLayout = true
    private val browser = WebView(context)
    private val client = OkHttpClientProvider.createClient().newBuilder().cookieJar(CookieJar.NO_COOKIES)
        .followRedirects(false).followSslRedirects(false).build()
    private val onReaderEvent by EventDispatcher()
    @Volatile private var file: HttpUrl? = null
    @Volatile private var format = ""
    private var initialDisplay = "{}"
    private var startPosition = 0.0
    private var closed = false

    init {
        descendantFocusability = FOCUS_BLOCK_DESCENDANTS
        // Chromium exposes virtual focusable descendants even when its native
        // view cannot take focus. The parent page owns D-pad input and narration.
        browser.importantForAccessibility = IMPORTANT_FOR_ACCESSIBILITY_NO_HIDE_DESCENDANTS
        browser.isFocusableInTouchMode = false
        browser.isFocusable = false
        browser.settings.apply {
            javaScriptEnabled = true
            allowFileAccess = false
            allowContentAccess = false
            cacheMode = WebSettings.LOAD_NO_CACHE
            mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
        }
        browser.addJavascriptInterface(object {
            @JavascriptInterface fun send(json: String) {
                if (json.length <= 65536) post { if (!closed) onReaderEvent(mapOf("json" to json)) }
            }
        }, "BookEvents")
        browser.webViewClient = object : WebViewClient() {
            override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest) =
                request.isForMainFrame || request.url.scheme != "blob"

            override fun shouldInterceptRequest(view: WebView, request: WebResourceRequest): WebResourceResponse {
                val uri = request.url
                if (uri.scheme != "https" || uri.authority != "tv-reader.invalid" || uri.query != null) return denied()
                val path = uri.path ?: return denied()
                return try {
                    if (path == "/book") bookResponse(request)
                    else {
                        if (request.method != "GET" || path.split('/').drop(1).any { it.isEmpty() || it == "." || it == ".." || '\\' in it }) return denied()
                        val type = when (path.substringAfterLast('.')) {
                            "html" -> "text/html"
                            "css" -> "text/css"
                            "js", "mjs" -> "text/javascript"
                            "wasm" -> "application/wasm"
                            else -> "application/octet-stream"
                        }
                        WebResourceResponse(type, null, context.assets.open("reader$path"))
                    }
                } catch (_: Exception) { denied() }
            }
            override fun onPageFinished(view: WebView, url: String) {
                if (!closed && url == "$origin/index.html") {
                    browser.evaluateJavascript("typeof tvBook === 'object' && (tvBook.start(" +
                        JSONObject.quote(format) + ",$startPosition," + JSONObject.quote(initialDisplay) + "), true)") { result ->
                        if (!closed && result != "true") onReaderEvent(mapOf("json" to """{"kind":"error"}"""))
                    }
                }
            }
        }
        addView(browser, FrameLayout.LayoutParams(-1, -1))
    }

    private fun bookResponse(request: WebResourceRequest): WebResourceResponse {
        val url = file ?: return denied()
        if (request.method !in setOf("GET", "HEAD")) return denied()
        val range = request.requestHeaders.entries.firstOrNull { it.key.equals("X-Reader-Range", true) }?.value
        if (range != null && !range.matches(Regex("""bytes=(\d+-\d*|-\d+)"""))) return denied()
        if (request.requestHeaders.keys.any { it.equals("Range", true) }) return denied()
        if (range == null && format in setOf("epub", "cbz")) return denied()
        val network = Request.Builder().url(url).method(request.method, null).header("Accept-Encoding", "identity")
        if (range != null) network.header("Range", range)
        val response = client.newCall(network.build()).execute()
        val stream = response.body
        val partial = range != null && response.code == 206
        val whole = response.code == 200 && (range == null || format == "pdf")
        if ((!partial && !whole) || stream == null || response.headers.values("Content-Encoding").any { !it.equals("identity", true) }
            || (partial && response.headers.values("Content-Range").size != 1)
            || (!partial && response.header("Content-Range") != null)
            || listOf("Content-Length", "Content-Type", "Content-Encoding", "ETag", "Last-Modified")
                .any { response.headers.values(it).size > 1 }) {
            response.close()
            return denied()
        }
        val headers = mutableMapOf("Cache-Control" to "no-store")
        // WebView owns the length and position of the intercepted stream. Keep
        // the origin's range response separate, including its original validators.
        headers["X-Reader-Status"] = response.code.toString()
        for (name in listOf("Content-Type", "Content-Length", "Content-Range", "Accept-Ranges", "ETag", "Last-Modified")) {
            response.header(name)?.let { headers["X-Reader-$name"] = it }
        }
        return WebResourceResponse(if (format == "pdf") "application/pdf" else "application/octet-stream",
            null, 200, "OK", headers, stream.byteStream())
    }

    fun open(value: String?) {
        if (value == null || file != null) return
        val book = JSONObject(value)
        val url = book.getString("url").toHttpUrl()
        require(url.username.isEmpty() && url.password.isEmpty())
        file = url
        format = book.getString("format")
        initialDisplay = book.getJSONObject("display").toString()
        startPosition = book.getDouble("position")
        browser.loadUrl("$origin/index.html")
    }
    fun configure(display: String) { if (!closed) browser.evaluateJavascript("tvBook.configure(${JSONObject.quote(display)})", null) }
    fun go(target: String) { if (!closed) browser.evaluateJavascript("tvBook.go(${JSONObject.quote(target)})", null) }
    fun turn(direction: Int) { if (!closed) browser.evaluateJavascript("tvBook.turn(${direction.coerceIn(-1, 1)})", null) }
    fun unlock(password: String) { if (!closed) browser.evaluateJavascript("tvBook.unlock(${JSONObject.quote(password)})", null) }
    fun closeBook() {
        closed = true
        file = null
        client.dispatcher.cancelAll()
        client.connectionPool.evictAll()
        browser.removeJavascriptInterface("BookEvents")
        browser.stopLoading()
        removeView(browser)
        browser.destroy()
    }
}

class TVBookModule : Module() {
    override fun definition() = ModuleDefinition {
        Name("TVBook")
        View(TVBookView::class) {
            Events("onReaderEvent")
            Prop("document") { view: TVBookView, value: String? -> view.open(value) }
            AsyncFunction("configure") { view: TVBookView, display: String -> view.configure(display) }
            AsyncFunction("go") { view: TVBookView, target: String -> view.go(target) }
            AsyncFunction("turn") { view: TVBookView, direction: Int -> view.turn(direction) }
            AsyncFunction("unlock") { view: TVBookView, password: String -> view.unlock(password) }
            OnViewDestroys { view: TVBookView -> view.closeBook() }
        }
    }
}
