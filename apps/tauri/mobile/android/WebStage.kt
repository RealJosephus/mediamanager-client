package dev.mediamanager.playback

import android.annotation.SuppressLint
import android.app.Activity
import android.graphics.Bitmap
import android.net.Uri
import android.os.Message
import android.view.View
import android.view.ViewGroup
import android.webkit.CookieManager
import android.webkit.RenderProcessGoneDetail
import android.webkit.WebChromeClient
import android.webkit.WebResourceRequest
import android.webkit.WebView
import android.webkit.WebViewClient
import androidx.webkit.ProfileStore
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature
import app.tauri.plugin.JSObject
import java.io.File
import java.security.MessageDigest
import org.json.JSONArray
import org.json.JSONObject

/** Plain system views. No Tauri activity hooks, message listeners or JavascriptInterface. */
internal class WebStage(private val host: Activity, private val panel: WebView, private val scope: String) {
    companion object {
        val multipleProfiles get() = WebViewFeature.isFeatureSupported(WebViewFeature.MULTI_PROFILE)
        val token = Regex("[0-9a-f]{32}")
        fun allowed(address: String?): Boolean {
            if (address.isNullOrBlank() || address.length > 32768 || address.any { it.isISOControl() || it == '\\' }) return false
            val uri = Uri.parse(address)
            if (uri.scheme?.lowercase() !in listOf("https", "http") || uri.userInfo != null) return false
            val domain = uri.host?.lowercase()?.trimEnd('.') ?: return false
            return domain.isNotBlank() && domain !in listOf("ipc.localhost", "tauri.localhost", "asset.localhost", "settings-frame.localhost")
        }
    }

    private val tabs = mutableMapOf<String, Tab>()
    private val popups = mutableSetOf<WebView>()
    private val transfers = mutableMapOf<String, WebTransfers>()
    private var visible: String? = null
    private val closed = mutableSetOf<String>()

    private fun partition(profile: String): String {
        require(profile == "default" || (multipleProfiles && token.matches(profile)))
        val digest = MessageDigest.getInstance("SHA-256").digest((scope + "\u0000" + profile).toByteArray())
        return "mm-" + digest.joinToString("") { "%02x".format(it) }
    }

    private fun files(profile: String) = transfers.getOrPut(profile) {
        WebTransfers(host, partition(profile), profile)
    }

    private fun isolated(profile: String): WebView {
        check(profile !in closed)
        val name = partition(profile)
        val view = WebView(host)
        // setProfile implicitly creates the partition and must precede all other view methods.
        if (multipleProfiles) WebViewCompat.setProfile(view, name)
        return view
    }

    private fun destroy(view: WebView) {
        (view.parent as? ViewGroup)?.removeView(view)
        view.destroy()
    }

    private inner class Tab(val profile: String, var requested: String) {
        val view = isolated(profile)
        val pending = ArrayList<String>()
        var loading = true
        var crashed = false

        @SuppressLint("SetJavaScriptEnabled")
        fun start() {
            view.visibility = View.INVISIBLE
            view.settings.apply {
                allowFileAccess = false
                allowContentAccess = false
                javaScriptEnabled = true
                domStorageEnabled = true
                setSupportMultipleWindows(true)
                javaScriptCanOpenWindowsAutomatically = false
                mediaPlaybackRequiresUserGesture = true
                useWideViewPort = true
                loadWithOverviewMode = true
                setSupportZoom(true)
                builtInZoomControls = true
                displayZoomControls = false
            }
            view.webViewClient = object : WebViewClient() {
                override fun shouldOverrideUrlLoading(web: WebView, request: WebResourceRequest): Boolean =
                    request.isForMainFrame && !allowed(request.url.toString())
                @Deprecated("Compatibility with older WebView versions")
                override fun shouldOverrideUrlLoading(web: WebView, url: String): Boolean = !allowed(url)
                override fun onPageStarted(web: WebView, url: String, icon: Bitmap?) { loading = true }
                override fun onPageFinished(web: WebView, url: String) { loading = false }
                override fun onRenderProcessGone(web: WebView, detail: RenderProcessGoneDetail): Boolean {
                    crashed = true
                    loading = false
                    transfers[profile]?.detach(web)
                    destroy(web)
                    return true
                }
            }
            view.webChromeClient = object : WebChromeClient() {
                override fun onCreateWindow(source: WebView, dialog: Boolean, gesture: Boolean, result: Message): Boolean {
                    if (!gesture || pending.size >= 8 || popups.size >= 8) return false
                    val transport = result.obj as? WebView.WebViewTransport ?: return false
                    val child = isolated(profile)
                    popups.add(child)
                    fun release() {
                        if (popups.remove(child)) destroy(child)
                    }
                    child.settings.allowFileAccess = false
                    child.settings.allowContentAccess = false
                    child.webViewClient = object : WebViewClient() {
                        private fun capture(url: String): Boolean {
                            if (allowed(url) && popups.contains(child) && pending.size < 8) pending.add(url)
                            panel.post { release() }
                            return true
                        }
                        override fun shouldOverrideUrlLoading(web: WebView, request: WebResourceRequest) = capture(request.url.toString())
                        @Deprecated("Compatibility with older WebView versions")
                        override fun shouldOverrideUrlLoading(web: WebView, url: String) = capture(url)
                        override fun onRenderProcessGone(web: WebView, detail: RenderProcessGoneDetail): Boolean {
                            release()
                            return true
                        }
                    }
                    transport.webView = child
                    result.sendToTarget()
                    panel.postDelayed({ release() }, 10000)
                    return true
                }
            }
            view.setDownloadListener { url, agent, disposition, type, length ->
                if (!crashed) {
                    val cookies = if (multipleProfiles) WebViewCompat.getProfile(view).cookieManager else CookieManager.getInstance()
                    files(profile).start(view, cookies, url, agent, disposition, type, length)
                }
            }
            view.loadUrl(requested)
        }

        fun hide() {
            if (crashed) return
            view.evaluateJavascript("document.querySelectorAll('audio,video').forEach(m=>m.pause())", null)
            view.onPause()
            view.visibility = View.INVISIBLE
            view.clearFocus()
        }

        fun close() {
            if (!crashed) {
                transfers[profile]?.detach(view)
                view.stopLoading()
                destroy(view)
            }
        }

        fun snapshot(): JSObject = JSObject().apply {
            put("url", if (crashed) requested else view.url?.takeIf { allowed(it) } ?: requested)
            put("title", if (crashed) "" else view.title?.take(512) ?: "")
            put("loading", loading)
            put("crashed", crashed)
            put("canGoBack", !crashed && view.canGoBack())
            put("canGoForward", !crashed && view.canGoForward())
            put("popups", JSONArray(pending))
            pending.clear()
        }
    }

    private fun close(key: String) {
        tabs.remove(key)?.close()
        if (visible == key) visible = null
    }

    fun shutdown() {
        tabs.keys.toList().forEach(::close)
        popups.forEach(::destroy)
        popups.clear()
        transfers.values.forEach { it.shutdown() }
        transfers.clear()
    }

    private fun present(key: String?, bounds: JSONObject?) {
        if (visible != key) visible?.let { tabs[it]?.hide() }
        if (key == null) { visible = null; return }
        val tab = tabs.getValue(key)
        check(!tab.crashed && bounds != null)
        val left = bounds.getInt("x")
        val top = bounds.getInt("y")
        val width = minOf(bounds.getInt("width"), panel.width - left)
        val height = minOf(bounds.getInt("height"), panel.height - top)
        require(left >= 0 && top >= 0 && width > 0 && height > 0)
        val parent = panel.parent as ViewGroup
        val view = tab.view
        if (view.parent == null) parent.addView(view, ViewGroup.LayoutParams(width, height))
        view.layoutParams = view.layoutParams.apply { this.width = width; this.height = height }
        view.x = panel.x + left
        view.y = panel.y + top
        view.visibility = View.VISIBLE
        view.onResume()
        visible = key
    }

    fun handle(data: JSONObject, play: (File) -> Unit): JSObject {
        val key = data.optString("tabId", "")
        val profile = data.optString("profileId", "default")
        val id = data.optString("id", "")
        val response = JSObject()
        fun tab() = tabs.getValue(key).also { check(!it.crashed) }
        when (data.getString("operation")) {
            "open" -> {
                val info = data.getJSONObject("profile")
                val url = data.getString("url")
                require(allowed(url) && token.matches(key) && !tabs.containsKey(key) && !info.getBoolean("ephemeral"))
                val item = Tab(info.getString("id"), url)
                try { item.start(); tabs[key] = item }
                catch (error: Exception) { item.close(); throw error }
            }
            "read" -> return tabs.getValue(key).snapshot()
            "navigate" -> {
                val url = data.getString("url")
                require(allowed(url))
                tab().apply { requested = url; loading = true; view.loadUrl(url) }
            }
            "back" -> tab().view.goBack()
            "forward" -> tab().view.goForward()
            "reload" -> tab().view.reload()
            "find" -> {
                val view = tab().view
                val text = data.getString("text")
                if (view.tag == text) view.findNext(!data.optBoolean("backwards"))
                else { view.tag = text; view.findAllAsync(text) }
            }
            "present" -> present(key.takeIf { it.isNotEmpty() }, data.optJSONObject("bounds"))
            "close" -> close(key)
            "hibernate" -> {
                partition(profile)
                tabs.filterValues { it.profile != profile }.keys.toList().forEach(::close)
                popups.forEach(::destroy)
                popups.clear()
            }
            "deleteProfile" -> {
                require(profile != "default" && multipleProfiles)
                val name = partition(profile)
                tabs.filterValues { it.profile == profile }.keys.toList().forEach(::close)
                transfers.remove(profile)?.shutdown()
                ProfileStore.getInstance().deleteProfile(name)
                closed.add(profile)
            }
            "downloads" -> response.put("items", transfers[profile]?.items() ?: JSONArray())
            "forgetDownload" -> transfers[profile]?.forget(id)
            "deleteDownload" -> files(profile).delete(id)
            "playDownload" -> {
                val media = files(profile).resolve(id)
                require(WebTransfers.playable(media))
                present(null, null)
                play(media)
            }
            else -> throw IllegalArgumentException("Invalid web operation")
        }
        return response
    }
}
