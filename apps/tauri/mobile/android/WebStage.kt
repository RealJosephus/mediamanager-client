package dev.mediamanager.playback

import android.annotation.SuppressLint
import android.app.Activity
import android.content.Intent
import android.graphics.Bitmap
import android.net.Uri
import android.net.http.SslError
import android.webkit.SslErrorHandler
import android.os.Handler
import android.os.Looper
import android.os.Message
import android.graphics.Color
import android.view.KeyEvent
import android.widget.FrameLayout
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat
import android.view.MotionEvent
import android.view.View
import android.view.ViewGroup
import android.webkit.CookieManager
import android.webkit.HttpAuthHandler
import android.webkit.RenderProcessGoneDetail
import android.webkit.WebChromeClient
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebView
import android.webkit.WebViewClient
import androidx.webkit.ProfileStore
import androidx.webkit.ProxyConfig
import androidx.webkit.ProxyController
import androidx.webkit.UserAgentMetadata
import androidx.webkit.WebSettingsCompat
import androidx.webkit.WebStorageCompat
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature
import app.tauri.plugin.JSObject
import java.io.File
import java.io.ByteArrayInputStream
import java.net.URI
import java.security.MessageDigest
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.Executor
import org.json.JSONArray
import org.json.JSONObject

/** WebKit owns a single process-wide override. Changes and navigation wait
 * on its completion listener, including across host activity recreation. */
internal object WebStageProxy {
    private val main = Handler(Looper.getMainLooper())
    private val executor = Executor { work -> main.post(work) }
    private val waiting = mutableListOf<(Boolean) -> Unit>()
    private const val LOOPBACK = "127.0.0.1"
    private const val LOCAL_USER = "mediamanager"
    private val secret = Regex("[A-Za-z0-9_-]{43}")
    private var manual = false

    fun supported() = WebViewFeature.isFeatureSupported(WebViewFeature.PROXY_OVERRIDE)

    private fun bridge(): URI {
        val endpoint = URI(PlaybackSurface.networkProxyBridge())
        check(endpoint.scheme == "http" && endpoint.host == LOOPBACK && endpoint.port in 1..65535 &&
              endpoint.rawPath.isNullOrEmpty() && endpoint.rawQuery == null && endpoint.rawFragment == null)
        return endpoint
    }

    fun refresh(done: (Boolean) -> Unit) {
        check(Looper.myLooper() == Looper.getMainLooper())
        waiting.add(done)
        if (waiting.size == 1) update()
    }

    private fun finish(success: Boolean) {
        val listeners = waiting.toList()
        waiting.clear()
        for (listener in listeners) listener(success)
    }

    private fun update() {
        if (!supported()) {
            // Older system WebViews retain their platform route. The host
            // exposes that distinction separately from native HTTP support.
            manual = false
            finish(true)
            return
        }
        try {
            val mode = PlaybackSurface.networkProxyMode()
            val listener = Runnable {
                if (mode != PlaybackSurface.networkProxyMode()) {
                    update()
                } else {
                    manual = mode == "manual"
                    finish(true)
                }
            }
            val controller = ProxyController.getInstance()
            if (mode == "system") {
                controller.clearProxyOverride(executor, listener)
                return
            }
            val config = ProxyConfig.Builder()
            when (mode) {
                "direct" -> config.addDirect()
                "manual" -> {
                    // Retain WebKit's implicit loopback and link-local
                    // exclusions, including all host-owned Tauri origins.
                    val port = bridge().port
                    config.addProxyRule("http://127.0.0.1:$port")
                        .addBypassRule("*.localhost")
                        .addBypassRule("localhost")
                        .addBypassRule(LOOPBACK)
                }
                else -> error("Invalid web proxy mode")
            }
            controller.setProxyOverride(config.build(), executor, listener)
        } catch (_: Exception) {
            manual = false
            finish(false)
        }
    }

    fun authenticate(handler: HttpAuthHandler, host: String?, realm: String?) {
        // Android does not tell us whether this challenge came from the
        // origin or proxy. A hostname alone cannot authenticate a gateway.
        // The relay's per-process challenge is independent of its password.
        val password = runCatching {
            if (!manual || host != LOOPBACK || realm == null || !secret.matches(realm) ||
                PlaybackSurface.networkProxyMode() != "manual") return@runCatching null
            val expected = PlaybackSurface.networkProxyRealm() ?: return@runCatching null
            if (!MessageDigest.isEqual(realm.toByteArray(), expected.toByteArray())) return@runCatching null
            val userInfo = bridge().rawUserInfo ?: return@runCatching null
            if (!userInfo.startsWith("$LOCAL_USER:")) return@runCatching null
            userInfo.substringAfter(':').takeIf(secret::matches)
        }.getOrNull()
        if (password == null) handler.cancel() else handler.proceed(LOCAL_USER, password)
    }
}

/** Plain system views. No Tauri activity hooks, message listeners or JavascriptInterface. */
internal class WebStage(private val host: Activity, private val panel: WebView, private val scope: String,
                        private val filterOwner: Long) {
    private external fun blocks(owner: Long, resource: String, source: String, kind: String, method: String): Boolean
    private external fun cosmetics(owner: Long, source: String): String?
    @Volatile private var filtering = false
    private val filterExceptions = ConcurrentHashMap<String, Set<String>>()

    private fun filtersActive(profile: String, source: String): Boolean {
        if (!filtering) return false
        val host = Uri.parse(source).host?.lowercase() ?: return false
        return filterExceptions[profile]?.contains(host) != true
    }

    private fun resourceKind(request: WebResourceRequest): String {
        val headers = request.requestHeaders
        val destination = headers.entries.firstOrNull { it.key.equals("sec-fetch-dest", true) }?.value
        when (destination) {
            "iframe", "frame" -> return "subdocument"
            "script", "worker", "sharedworker" -> return "script"
            "style" -> return "stylesheet"
            "image", "font" -> return destination
            "video", "audio", "track" -> return "media"
            "empty" -> return "xmlhttprequest"
        }
        val accept = headers.entries.firstOrNull { it.key.equals("accept", true) }?.value.orEmpty()
        if (accept.startsWith("image/")) return "image"
        if (accept.startsWith("text/css")) return "stylesheet"
        if (accept.startsWith("text/html")) return "subdocument"
        return when (request.url.lastPathSegment?.substringAfterLast('.')?.lowercase()) {
            "js", "mjs" -> "script"
            "css" -> "stylesheet"
            "woff", "woff2", "otf", "ttf" -> "font"
            "png", "webp", "svg", "jpg", "jpeg", "gif", "avif" -> "image"
            "mp4", "webm", "mp3", "m4a", "m4s", "ts" -> "media"
            "json" -> "xmlhttprequest"
            else -> "other"
        }
    }
    companion object {
        val multipleProfiles get() = WebViewFeature.isFeatureSupported(WebViewFeature.MULTI_PROFILE)
        val dataDeletion get() = WebViewFeature.isFeatureSupported(WebViewFeature.DELETE_BROWSING_DATA)
        fun capabilities(): JSObject {
            return JSObject().apply {
                put("namedProfiles", multipleProfiles)
                put("privateProfiles", multipleProfiles)
                put("pageTools", JSONArray().put("print").put("screenshot"))
                put("menuClip", true)
                put("downloadTargets", "http")
                put("documentScripts", WebViewFeature.isFeatureSupported(WebViewFeature.DOCUMENT_START_SCRIPT))
                // Legacy WebViews expose only the process default store. Never
                // grant a workspace permission to erase that entire store.
                if (multipleProfiles) {
                    val kinds = JSONArray().put("cookies")
                    if (dataDeletion) kinds.put("all")
                    put("dataRemoval", JSONObject()
                        .put("kinds", kinds).put("recent", JSONArray())
                        .put("bySite", if (dataDeletion) JSONArray().put("all") else JSONArray())
                        .put("siteScope", if (dataDeletion) "domain" else "none"))
                }
            }
        }
        val token = Regex("[0-9a-f]{32}")
        private fun origin(address: String?): String? {
            val raw = address?.removePrefix("blob:") ?: return null
            if (!allowed(raw)) return null
            val uri = Uri.parse(raw)
            val scheme = uri.scheme?.lowercase() ?: return null
            val host = uri.host?.lowercase() ?: return null
            val domain = if (host.contains(':') && !host.startsWith("[")) "[$host]" else host
            val port = uri.port
            val suffix = if (port == -1 || port == (if (scheme == "https") 443 else 80)) "" else ":$port"
            return "$scheme://$domain$suffix"
        }
        fun allowed(address: String?): Boolean {
            if (address.isNullOrBlank() || address.length > 32768 || address.any { it.isISOControl() || it == '\\' }) return false
            val uri = Uri.parse(address)
            if (uri.scheme?.lowercase() !in listOf("https", "http") || uri.userInfo != null) return false
            val domain = uri.host?.lowercase()?.trimEnd('.') ?: return false
            return domain.isNotBlank() && domain !in listOf("ipc.localhost", "tauri.localhost", "asset.localhost", "settings-frame.localhost")
        }
    }

    private val tabs = mutableMapOf<String, Tab>()
    private val temporary = mutableSetOf<String>()
    init {
        // AndroidX partitions can have on-disk caches. Retire orphaned
        // private stores after an abrupt process exit, never regular stores.
        if (multipleProfiles) {
            val store = ProfileStore.getInstance()
            store.allProfileNames.filter { it.matches(Regex("mm-private-[0-9a-f]{64}")) }
                .forEach { runCatching { store.deleteProfile(it) } }
        }
    }

    private fun register(info: JSONObject): String {
        val id = info.getString("id")
        if (info.getBoolean("ephemeral")) {
            require(multipleProfiles && token.matches(id))
            temporary.add(id)
        } else require(id !in temporary)
        return id
    }
    private val popups = mutableSetOf<WebView>()
    private val transfers = mutableMapOf<String, WebTransfers>()
    private data class Permission(val popups: Boolean, val downloads: Boolean)
    private val permissions = ConcurrentHashMap<String, Map<String, Permission>>()
    private fun allows(profile: String, address: String?, popups: Boolean = false): Boolean {
        val source = origin(address) ?: return false
        val rule = permissions[profile]?.get(source) ?: return true
        return if (popups) rule.popups else rule.downloads
    }

    private fun permissions(request: JSONObject) {
        val profile = register(request.getJSONObject("profile"))
        partition(profile)
        val rules = request.getJSONArray("permissions")
        val next = mutableMapOf<String, Permission>()
        for (index in 0 until rules.length()) {
            val rule = rules.getJSONObject(index)
            val site = rule.getString("origin")
            require(origin(site) == site && !next.containsKey(site))
            next[site] = Permission(rule.getBoolean("popups"), rule.getBoolean("downloads"))
        }
        permissions[profile] = next
    }
    private var visible: String? = null
    private var screen: QuestWebDisplay? = null

    fun launchScreen(data: JSONObject, intent: Intent, launch: (Intent) -> Unit) {
        val key = data.getString("tabId")
        val tab = tabs.getValue(key)
        check(screen == null && key == visible && tab.profile == data.getString("profileId") &&
            !tab.loading && !tab.crashed && tab.view.parent != null) { "Web viewport changed" }
        tab.exitFullscreen()
        val session = QuestWebDisplay(host, tab.view, data) { screen = null }
        screen = session
        try {
            session.launch(intent)
            launch(intent)
        } catch (failure: Exception) {
            session.close(true)
            throw failure
        }
    }

    fun endScreen() { screen?.close(true) }
    private val closed = mutableSetOf<String>()

    private fun partition(profile: String): String {
        require(profile == "default" || (multipleProfiles && token.matches(profile)))
        val digest = MessageDigest.getInstance("SHA-256").digest((scope + "\u0000" + profile).toByteArray())
        return (if (profile in temporary) "mm-private-" else "mm-") + digest.joinToString("") { "%02x".format(it) }
    }

    private fun files(profile: String) = transfers.getOrPut(profile) {
        WebTransfers(host, partition(profile), profile) { allows(profile, it) }
    }

    private fun isolated(profile: String, mode: String = "auto", userAgent: String? = null): WebView {
        require(mode in setOf("auto", "mobile", "desktop", "hybrid-watch"))
        require(userAgent == null || (userAgent.length in 1..2048 && userAgent.trim() == userAgent && userAgent.all { it.code in 32..126 }))
        check(profile !in closed)
        val name = partition(profile)
        val view = WebView(host)
        // setProfile implicitly creates the partition and must precede all other view methods.
        try {
            if (multipleProfiles) WebViewCompat.setProfile(view, name)
            val settings = view.settings
            val native = settings.userAgentString
            val agent = userAgent ?: WebIdentity.agent(native, mode)
            if (agent.isNotBlank() && agent != native) settings.userAgentString = agent
            if (WebViewFeature.isFeatureSupported(WebViewFeature.USER_AGENT_METADATA)) {
                try {
                    val metadata = WebSettingsCompat.getUserAgentMetadata(settings)
                    val brands = metadata.brandVersionList.filterNot { WebIdentity.hostBrand(it.brand) }
                    // A null model restores the device default. Clear it explicitly, even
                    // for automatic mode and providers with no usable brand list.
                    val reduced = UserAgentMetadata.Builder(metadata).setModel("")
                        .setMobile(mode == "mobile" || (mode == "auto" && metadata.isMobile))
                    if (brands.isNotEmpty()) reduced.setBrandVersionList(brands)
                    if (mode == "desktop" || mode == "hybrid-watch") {
                        val platform = when {
                            agent.contains("Windows") -> "Windows"
                            agent.contains("Macintosh") -> "macOS"
                            else -> "Linux"
                        }
                        reduced.setPlatform(platform).setPlatformVersion("")
                    }
                    WebSettingsCompat.setUserAgentMetadata(settings, reduced.build())
                } catch (_: UnsupportedOperationException) {
                    // Some vendor providers expose only the UA string.
                } catch (_: IllegalArgumentException) {
                    // Incomplete provider metadata must not prevent navigation.
                }
            }
        }
        catch (error: Exception) { view.destroy(); throw error }
        return view
    }

    fun clearData(request: JSONObject, done: () -> Unit) {
        check(multipleProfiles) { "Cannot erase a shared WebView store" }
        val info = request.getJSONObject("profile")
        val kind = request.getString("kind")
        require(request.isNull("hours"))
        val site = if (request.isNull("site")) null else request.getString("site")
        require(site == null || allowed(site))
        require((kind == "all" && dataDeletion) || (kind == "cookies" && site == null))
        // A temporary view also covers a profile whose tabs are hibernated. A
        // ProfileStore.getProfile lookup would keep that partition in memory.
        val view = isolated(register(info))
        val complete = Runnable { destroy(view); done() }
        try {
            val owner = WebViewCompat.getProfile(view)
            when {
                kind == "cookies" -> owner.cookieManager.removeAllCookies { complete.run() }
                site == null -> WebStorageCompat.deleteBrowsingData(owner.webStorage, complete)
                else -> WebStorageCompat.deleteBrowsingDataForSite(owner.webStorage, site, complete)
            }
        } catch (error: Exception) {
            destroy(view)
            throw error
        }
    }

    private fun destroy(view: WebView) {
        (view.parent as? ViewGroup)?.removeView(view)
        view.destroy()
    }

    private inner class Tab(val profile: String, var requested: String, val sites: List<String>?,
                            val mode: String, private val probe: JSONObject?, language: String, private val userAgent: String?) {
        private val headers = if (language.isEmpty()) emptyMap() else {
            require(language.length <= 2304 && language.matches(Regex("[a-zA-Z0-9, ;=.-]+")))
            mapOf("Accept-Language" to language)
        }
        val view = isolated(profile, mode, userAgent)
        fun load(url: String) {
            cancelCertificate()
            view.loadUrl(url, headers)
        }
        private var certificate: JSONObject? = null
        private var certificateHandler: SslErrorHandler? = null

        fun resolveCertificate(id: String, allow: Boolean) {
            require(certificate?.optString("id") == id)
            val handler = checkNotNull(certificateHandler)
            certificate = null
            certificateHandler = null
            if (allow) handler.proceed() else handler.cancel()
        }

        fun cancelCertificate() {
            certificate?.let { resolveCertificate(it.getString("id"), false) }
        }

        fun authentication(): JSObject {
            val result = JSObject()
            if (crashed || sites == null || probe == null) return result
            val address = probe.getString("origin")
            val names = probe.getJSONArray("cookieNames")
            require(origin(address) == address && permits(address) && names.length() in 1..8)
            val requestedNames = List(names.length()) { names.getString(it) }.toSet()
            val cookies = if (multipleProfiles) WebViewCompat.getProfile(view).cookieManager else CookieManager.getInstance()
            val present = cookies.getCookie(address).orEmpty().splitToSequence(';').any {
                it.contains('=') && it.substringBefore('=').trim() in requestedNames
            }
            result.put("authenticated", present)
            return result
        }

        val pending = ArrayList<String>()
        private var scriptLink: String? = null
        private fun interceptNavigation(url: String): Boolean {
            if (!permits(url)) return true
            if (sites == null && url.startsWith("https://", ignoreCase = true) &&
                Uri.parse(url).encodedPath?.endsWith(".user.js", ignoreCase = true) == true &&
                WebViewFeature.isFeatureSupported(WebViewFeature.DOCUMENT_START_SCRIPT)) {
                scriptLink = url
                return true
            }
            return false
        }
        var contextMenu: JSONObject? = null
        private var findResult: JSONObject? = null
        private var pressSerial = 0L
        private var touchMedia: JSONObject? = null

        private fun probeMedia(x: Float, y: Float, serial: Long) {
            if (serial != pressSerial || crashed || suspended) return
            val width = view.width
            val height = view.height
            if (width <= 0 || height <= 0 || !x.isFinite() || !y.isFinite()) return
            // Use the child's own visual viewport, including its page scale when pinched.
            view.evaluateJavascript("""
                (() => {
                  const viewport = window.visualViewport;
                  const x = ${x / width} * (viewport?.width || innerWidth) + (viewport?.offsetLeft || 0);
                  const y = ${y / height} * (viewport?.height || innerHeight) + (viewport?.offsetTop || 0);
                  const node = document.elementFromPoint(x, y);
                  if (!node || node.isContentEditable || node.closest('input,textarea,select')) return null;
                  const media = node.closest('video,audio,img') ||
                    document.elementsFromPoint(x,y).find(n => n.matches('video,audio'));
                  if (!media) return null;
                  return {media:media.currentSrc || media.src,link:node.closest('a[href]')?.href};
                })()
            """.trimIndent()) { raw ->
                if (serial != pressSerial || crashed || suspended || raw == null || raw.length > 70000) return@evaluateJavascript
                val result = runCatching { JSONObject(raw) }.getOrNull() ?: return@evaluateJavascript
                val targets = JSONObject()
                for (field in listOf("link", "media")) {
                    result.optString(field).takeIf { allowed(it) }?.let { targets.put(field, it) }
                }
                if (targets.length() > 0) touchMedia = targets
            }
        }

        @SuppressLint("ClickableViewAccessibility")
        private fun installMenu() {
            view.setOnTouchListener { _, event ->
                when (event.actionMasked) {
                    MotionEvent.ACTION_DOWN -> {
                        val serial = ++pressSerial
                        touchMedia = null
                        val x = event.x
                        val y = event.y
                        view.postDelayed({ probeMedia(x, y, serial) }, 160L)
                    }
                    MotionEvent.ACTION_POINTER_DOWN, MotionEvent.ACTION_CANCEL -> { pressSerial++; touchMedia = null }
                    MotionEvent.ACTION_UP -> if (event.eventTime - event.downTime < 160L) pressSerial++
                }
                false
            }
            view.setOnLongClickListener {
                if (crashed || suspended || loading) return@setOnLongClickListener false
                val hit = view.hitTestResult ?: return@setOnLongClickListener false
                if (hit.type == WebView.HitTestResult.EDIT_TEXT_TYPE) return@setOnLongClickListener false
                val targets = touchMedia ?: JSONObject()
                val address = hit.extra?.takeIf { allowed(it) }
                when (hit.type) {
                    WebView.HitTestResult.SRC_ANCHOR_TYPE -> if (address != null) targets.put("link", address)
                    WebView.HitTestResult.IMAGE_TYPE -> if (address != null) targets.put("media", address)
                    WebView.HitTestResult.SRC_IMAGE_ANCHOR_TYPE -> {
                        if (address != null) targets.put("media", address)
                        val serial = pressSerial
                        val source = view.url
                        var delivered = false
                        fun deliver() {
                            if (delivered || serial != pressSerial || suspended || crashed || view.url != source) return
                            delivered = true
                            if (targets.length() > 0) contextMenu = targets
                        }
                        val handler = Handler(Looper.getMainLooper()) { reply ->
                            if (!delivered) {
                                reply.data.getString("url")?.takeIf { allowed(it) }?.let { targets.put("link", it) }
                                reply.data.getString("src")?.takeIf { allowed(it) }?.let { targets.put("media", it) }
                                deliver()
                            }
                            true
                        }
                        view.requestFocusNodeHref(handler.obtainMessage())
                        view.postDelayed({ deliver() }, 300)
                        return@setOnLongClickListener true
                    }
                }
                if (targets.length() == 0) return@setOnLongClickListener false
                contextMenu = targets
                true
            }
        }

        fun clearMatches() {
            view.setFindListener(null)
            view.clearMatches()
            findResult = null
        }

        fun find(text: String, backwards: Boolean) {
            require(text.isNotEmpty() && text.length <= 4096)
            if (findResult?.optString("query") == text) { view.findNext(!backwards); return }
            clearMatches()
            val result = JSONObject().put("query", text)
            findResult = result
            var previous = backwards
            view.setFindListener { index, count, done ->
                if (done && findResult === result && !crashed) {
                    result.put("found", count > 0).put("total", count)
                    if (index in 0 until count) result.put("current", index + 1)
                    if (previous && count > 0) { previous = false; view.findNext(false) }
                }
            }
            view.findAllAsync(text)
        }
        var loading = true
        var crashed = false
        @Volatile private var document = requested
        private var styled = false

        fun permits(address: String): Boolean {
            if (!allowed(address)) return false
            if (sites == null) return true
            val uri = Uri.parse(address)
            if (uri.scheme != "https" || (uri.port != -1 && uri.port != 443)) return false
            val domain = uri.host?.lowercase() ?: return false
            return sites.any { rule ->
                if (rule.startsWith("*.")) domain == rule.drop(2) || domain.endsWith(rule.drop(1))
                else domain == rule
            }
        }

        fun refreshFilters() {
            if (crashed) return
            val active = filtersActive(profile, document)
            if (active) cosmetics(filterOwner, document)?.takeIf { it.isNotBlank() }?.let { view.evaluateJavascript(it, null) }
            else if (styled) view.evaluateJavascript("document.querySelectorAll('style[data-mm-cosmetics]').forEach(n=>n.remove())", null)
            styled = active
        }

        @SuppressLint("SetJavaScriptEnabled")
        fun start(initialization: String?) {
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
            installMenu()
            view.webViewClient = object : WebViewClient() {
                override fun onReceivedHttpAuthRequest(web: WebView, handler: HttpAuthHandler, host: String?, realm: String?) =
                    WebStageProxy.authenticate(handler, host, realm)

                override fun onReceivedSslError(web: WebView, handler: SslErrorHandler, error: SslError) {
                    val url = error.url ?: return handler.cancel()
                    val uri = Uri.parse(url)
                    if (crashed || certificate != null || uri.scheme != "https" || uri.host.isNullOrEmpty() ||
                        !permits(url) || url.substringBefore('#') != document.substringBefore('#')) {
                        handler.cancel()
                        return
                    }
                    val reason = when (error.primaryError) {
                        SslError.SSL_EXPIRED -> "expired"
                        SslError.SSL_NOTYETVALID -> "early"
                        SslError.SSL_IDMISMATCH -> "mismatch"
                        else -> "invalid"
                    }
                    certificateHandler = handler
                    certificate = JSONObject().put("id", java.util.UUID.randomUUID().toString())
                        .put("host", uri.encodedAuthority?.substringAfterLast('@')?.removeSuffix(":443")).put("reason", reason)
                }
                override fun shouldOverrideUrlLoading(web: WebView, request: WebResourceRequest): Boolean =
                    request.isForMainFrame && interceptNavigation(request.url.toString())
                @Deprecated("Compatibility with older WebView versions")
                override fun shouldOverrideUrlLoading(web: WebView, url: String): Boolean = interceptNavigation(url)
                override fun shouldInterceptRequest(web: WebView, request: WebResourceRequest): WebResourceResponse? {
                    // This callback runs off the main thread. Never access a WebView property here.
                    val page = document
                    if (request.isForMainFrame && sites != null && !permits(request.url.toString())) {
                        return WebResourceResponse("text/plain", "utf-8", 403, "Outside workspace", emptyMap(), ByteArrayInputStream(ByteArray(0)))
                    }
                    if (request.isForMainFrame || !filtersActive(profile, page)) return null
                    if (!blocks(filterOwner, request.url.toString(), page, resourceKind(request), request.method)) return null
                    return WebResourceResponse("text/plain", "utf-8", 403, "Blocked", mapOf("Cache-Control" to "no-store"),
                        ByteArrayInputStream(ByteArray(0)))
                }
                override fun onPageStarted(web: WebView, url: String, icon: Bitmap?) {
                    cancelCertificate()
                    if (sites != null && !permits(url)) { web.stopLoading(); return }
                    if (screen?.owns(web) == true) endScreen()
                    exitFullscreen()
                    if (findResult != null) clearMatches()
                    pressSerial++; touchMedia = null
                    loading = true; contextMenu = null; document = url
                }
                override fun onPageFinished(web: WebView, url: String) {
                    loading = false
                    if (!crashed && web.url == url) { document = url; refreshFilters() }
                }
                override fun onRenderProcessGone(web: WebView, detail: RenderProcessGoneDetail): Boolean {
                    cancelCertificate()
                    crashed = true
                    if (screen?.owns(web) == true) screen?.close(false)
                    exitFullscreen(false)
                    loading = false
                    transfers[profile]?.detach(web)
                    destroy(web)
                    return true
                }
            }
            view.webChromeClient = object : WebChromeClient() {
                override fun onShowCustomView(content: View, callback: WebChromeClient.CustomViewCallback) = enterFullscreen(content, callback)
                override fun onHideCustomView() = exitFullscreen(false)
                override fun onCreateWindow(source: WebView, dialog: Boolean, gesture: Boolean, result: Message): Boolean {
                    if (!gesture || pending.size >= 8 || popups.size >= 8 || !allows(profile, source.url ?: requested, true)) return false
                    val transport = result.obj as? WebView.WebViewTransport ?: return false
                    val child = isolated(profile, mode, userAgent)
                    val opener = document
                    popups.add(child)
                    fun release() {
                        if (popups.remove(child)) destroy(child)
                    }
                    child.settings.allowFileAccess = false
                    child.settings.allowContentAccess = false
                    child.webViewClient = object : WebViewClient() {
                        override fun onReceivedHttpAuthRequest(web: WebView, handler: HttpAuthHandler, host: String?, realm: String?) =
                            WebStageProxy.authenticate(handler, host, realm)

                        private fun capture(url: String): Boolean {
                            panel.post {
                                if (popups.contains(child) && !crashed && document == opener && permits(url)) {
                                    if (sites != null) {
                                        if (tabs[visible] === this@Tab) {
                                            requested = url
                                            loading = true
                                            load(url)
                                        }
                                    } else if (pending.size < 8) pending.add(url)
                                }
                                release()
                            }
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
                if (!crashed && tabs.values.any { it === this@Tab } && allows(profile, view.url ?: requested) && allows(profile, url)) {
                    val cookies = if (multipleProfiles) WebViewCompat.getProfile(view).cookieManager else CookieManager.getInstance()
                    files(profile).start(view, cookies, url, agent, disposition, type, length)
                }
            }
            if (initialization != null) {
                require(initialization.toByteArray().size <= 16 * 1024 * 1024)
                check(WebViewFeature.isFeatureSupported(WebViewFeature.DOCUMENT_START_SCRIPT))
                WebViewCompat.addDocumentStartJavaScript(view, initialization, setOf("*"))
            }
            load(requested)
        }

        private var fullscreenLayer: FrameLayout? = null
        private var fullscreenCallback: WebChromeClient.CustomViewCallback? = null

        private fun changed() {
            panel.post {
                if (!host.isDestroyed) panel.evaluateJavascript("window.dispatchEvent(new Event('host-web-display'))", null)
            }
        }

        private fun enterFullscreen(content: View, callback: WebChromeClient.CustomViewCallback) {
            val parent = host.window.decorView as? ViewGroup
            if (crashed || fullscreenLayer != null || parent == null || tabs[visible] !== this ||
                view.alpha == 0f || content.parent != null) {
                callback.onCustomViewHidden()
                return
            }
            val layer = FrameLayout(host)
            layer.setBackgroundColor(Color.BLACK)
            layer.isClickable = true
            val fill = ViewGroup.LayoutParams.MATCH_PARENT
            ViewCompat.setOnApplyWindowInsetsListener(layer) { _, insets ->
                val cutout = insets.getInsets(WindowInsetsCompat.Type.displayCutout())
                val x = maxOf(cutout.left, cutout.right)
                val y = maxOf(cutout.top, cutout.bottom)
                layer.setPadding(x, y, x, y)
                insets
            }
            try {
                layer.addView(content, FrameLayout.LayoutParams(fill, fill))
                parent.addView(layer, ViewGroup.LayoutParams(fill, fill))
                fullscreenCallback = callback
                fullscreenLayer = layer
                ViewCompat.requestApplyInsets(layer)
                content.requestFocus()
                layer.setOnKeyListener { _, key, event ->
                    if (key != KeyEvent.KEYCODE_BUTTON_B) false else {
                        if (event.action == KeyEvent.ACTION_UP && !event.isCanceled) {
                            panel.evaluateJavascript("window.dispatchEvent(new Event('host-back'))", null)
                        }
                        true
                    }
                }
                changed()
            } catch (_: RuntimeException) {
                layer.removeAllViews()
                parent.removeView(layer)
                fullscreenLayer = null
                fullscreenCallback = null
                callback.onCustomViewHidden()
            }
        }

        fun exitFullscreen(notify: Boolean = true) {
            val layer = fullscreenLayer ?: return
            val callback = fullscreenCallback
            fullscreenLayer = null
            fullscreenCallback = null
            layer.setOnKeyListener(null)
            ViewCompat.setOnApplyWindowInsetsListener(layer, null)
            layer.removeAllViews()
            (layer.parent as? ViewGroup)?.removeView(layer)
            if (notify && !crashed) runCatching { callback?.onCustomViewHidden() }
            changed()
        }

        private var suspended = false
        fun cover() {
            if (crashed) return
            exitFullscreen()
            view.clearFocus()
            view.importantForAccessibility = View.IMPORTANT_FOR_ACCESSIBILITY_NO_HIDE_DESCENDANTS
            // Keep the document visible to the engine. There must be no hit-test area on the panel.
            view.alpha = 0f
            view.x = panel.x + panel.width + 1f
        }

        fun hide() {
            if (crashed) return
            cover()
            if (!suspended) {
                if (WebViewFeature.isFeatureSupported(WebViewFeature.MUTE_AUDIO)) WebViewCompat.setAudioMuted(view, true)
                view.evaluateJavascript("document.querySelectorAll('audio,video').forEach(m=>m.pause())", null)
                view.onPause()
                suspended = true
            }
            view.visibility = View.INVISIBLE
        }

        fun reveal() {
            view.alpha = 1f
            view.importantForAccessibility = View.IMPORTANT_FOR_ACCESSIBILITY_AUTO
            view.visibility = View.VISIBLE
            if (suspended) {
                view.onResume()
                if (WebViewFeature.isFeatureSupported(WebViewFeature.MUTE_AUDIO)) WebViewCompat.setAudioMuted(view, false)
                suspended = false
            }
        }

        fun close() {
            cancelCertificate()
            if (screen?.owns(view) == true) screen?.close(false)
            exitFullscreen()
            pressSerial++; touchMedia = null
            if (!crashed) {
                view.setDownloadListener(null)
                transfers[profile]?.detach(view)
                view.stopLoading()
                destroy(view)
            }
        }

        fun snapshot(): JSObject = JSObject().apply {
            put("url", if (crashed) requested else view.url?.takeIf { allowed(it) } ?: requested)
            put("title", if (crashed) "" else view.title?.take(512) ?: "")
            put("loading", loading || certificate != null)
            certificate?.let { put("certificate", it) }
            put("crashed", crashed)
            put("nativeFullscreen", fullscreenLayer != null)
            put("canGoBack", !crashed && view.canGoBack())
            put("canGoForward", !crashed && view.canGoForward())
            put("popups", JSONArray(pending))
            scriptLink?.let { put("scriptLink", it) }
            scriptLink = null
            findResult?.let { put("matches", it) }
            contextMenu?.let { put("contextMenu", it) }
            contextMenu = null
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
        temporary.forEach { id -> runCatching { ProfileStore.getInstance().deleteProfile(partition(id)) } }
        temporary.clear()
        permissions.clear()
        filtering = false
        filterExceptions.clear()
    }

    private fun present(key: String?, bounds: JSONObject?, occluded: Boolean = false) {
        if (screen != null) {
            if (key == visible) return
            endScreen()
        }
        if (visible != key) {
            visible?.let { tabs[it]?.hide() }
            visible = null
        }
        if (key == null) return
        val tab = tabs.getValue(key)
        if (occluded) {
            tab.cover()
            panel.requestFocus()
            visible = key
            return
        }
        check(!tab.crashed && bounds != null)
        val left = bounds.getInt("x")
        val top = bounds.getInt("y")
        val width = minOf(bounds.getInt("width"), panel.width - left)
        val height = minOf(bounds.getInt("height"), panel.height - top)
        require(left >= 0 && top >= 0 && width > 0 && height > 0)
        val parent = panel.parent as ViewGroup
        val view = tab.view
        if (view.parent == null) parent.addView(view, ViewGroup.LayoutParams(width, height))
        if (parent.indexOfChild(view) < parent.indexOfChild(panel)) view.bringToFront()
        view.layoutParams = view.layoutParams.apply { this.width = width; this.height = height }
        view.x = panel.x + left
        view.y = panel.y + top
        tab.reveal()
        visible = key
    }

    fun exchange(data: JSONObject, callback: (JSObject) -> Unit) {
        val tab = tabs.getValue(data.getString("tabId"))
        val text = data.getString("text")
        require(!tab.crashed && text.toByteArray().size <= 512 * 1024)
        tab.view.evaluateJavascript(text) { raw ->
            val message = runCatching { org.json.JSONTokener(raw).nextValue() as? String }.getOrNull()
            callback(JSObject().apply { put("message", message ?: JSONObject.NULL) })
        }
    }

    fun handle(data: JSONObject, play: (File) -> Unit): JSObject {
        val key = data.optString("tabId", "")
        val profile = data.optString("profileId", "default")
        val id = data.optString("id", "")
        val response = JSObject()
        fun tab() = tabs.getValue(key).also { check(!it.crashed) }
        when (data.getString("operation")) {
            "refreshFilters" -> {
                check(data.getLong("filterOwner") == filterOwner)
                filtering = data.getBoolean("enabled")
                tabs.values.forEach { it.refreshFilters() }
            }
            "setFilterExceptions" -> {
                partition(profile)
                val hosts = data.getJSONArray("hosts")
                filterExceptions[profile] = (0 until hosts.length()).map { hosts.getString(it) }.toSet()
                tabs.values.filter { it.profile == profile }.forEach { it.refreshFilters() }
            }
            "setSitePermissions" -> permissions(data)
            "open" -> {
                val info = data.getJSONObject("profile")
                val url = data.getString("url")
                require(allowed(url) && token.matches(key) && !tabs.containsKey(key))
                val sites = data.optJSONArray("siteHosts")?.let { list -> List(list.length()) { list.getString(it) } }
                val userAgent = if (data.isNull("userAgent")) null else data.getString("userAgent")
                require(sites == null || userAgent == null)
                val item = Tab(register(info), url, sites, data.optString("contentMode", "auto"),
                    data.optJSONObject("authProbe"), data.optString("acceptLanguage", ""), userAgent)
                try {
                    require(item.permits(url))
                    item.hide()
                    item.start(if (data.isNull("initialization")) null else data.getString("initialization"))
                    tabs[key] = item
                }
                catch (error: Exception) { item.close(); throw error }
            }
            "read" -> return tabs.getValue(key).snapshot()
            "certificateDecision" -> tab().resolveCertificate(data.getString("id"), data.getBoolean("allow"))
            "menuClip" -> {
                val web = tab().view
                check(visible == key && screen == null && web.parent === panel.parent)
                if (data.isNull("clip")) web.bringToFront()
                else {
                    panel.bringToFront()
                    panel.requestFocus()
                }
            }
            "pageTool" -> {
                val web = tab().view
                check(tab().sites == null && visible == key && web.isShown &&
                    !tab().loading && web.url == data.getString("url"))
                when (data.getString("tool")) {
                    "print" -> {
                        val manager = host.getSystemService(android.content.Context.PRINT_SERVICE) as android.print.PrintManager
                        val name = web.title?.take(100)?.takeIf { it.isNotBlank() } ?: Uri.parse(data.getString("url")).host.orEmpty()
                        manager.print(name, web.createPrintDocumentAdapter(name), null)
                    }
                    "screenshot" -> {
                        require(web.width > 0 && web.height > 0 && web.width.toLong() * web.height <= 16777216)
                        val image = Bitmap.createBitmap(web.width, web.height, Bitmap.Config.ARGB_8888)
                        try {
                            val canvas = android.graphics.Canvas(image)
                            canvas.translate(-web.scrollX.toFloat(), -web.scrollY.toFloat())
                            web.draw(canvas)
                            val bytes = java.io.ByteArrayOutputStream()
                            check(image.compress(Bitmap.CompressFormat.PNG, 100, bytes) && bytes.size() <= 32 * 1024 * 1024)
                            response.put("png", android.util.Base64.encodeToString(bytes.toByteArray(), android.util.Base64.NO_WRAP))
                        } finally { image.recycle() }
                    }
                    else -> error("Invalid page tool")
                }
            }
            "authentication" -> return tab().authentication()
            "exitFullscreen" -> if (visible == key) tab().exitFullscreen()
            "navigate" -> {
                val url = data.getString("url")
                require(tab().permits(url))
                tab().apply { requested = url; loading = true; load(url) }
            }
            "back" -> tab().view.goBack()
            "forward" -> tab().view.goForward()
            "reload" -> tab().view.reload()
            "find" -> tab().find(data.getString("text"), data.optBoolean("backwards"))
            "clearMatches" -> tab().clearMatches()
            "stop" -> { val page = tab(); page.cancelCertificate(); page.view.stopLoading(); page.loading = false }
            "present" -> present(key.takeIf { it.isNotEmpty() && !data.optBoolean("pauseMedia") },
                data.optJSONObject("bounds"), data.optBoolean("occluded"))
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
                temporary.remove(profile)
                permissions.remove(profile)
                filterExceptions.remove(profile)
                closed.add(profile)
            }
            "downloadTarget" -> {
                val source = tab()
                val address = data.getString("url")
                val page = data.getString("page")
                check(visible == key && !source.loading && source.sites == null && source.view.url == page &&
                    allowed(address) && allows(source.profile, page) && allows(source.profile, address))
                val cookies = if (multipleProfiles) WebViewCompat.getProfile(source.view).cookieManager else CookieManager.getInstance()
                files(source.profile).start(source.view, cookies, address, null, null, null, -1L)
            }
            "readBookRange" -> {
                check(visible == null)
                val book = files(profile).resolve(id)
                val size = data.getLong("expectedBytes")
                val offset = data.getLong("offset")
                val length = data.getInt("length")
                require(WebTransfers.readable(book) && book.name == data.getString("fileName") &&
                    length in 1..262144 && size >= length && offset >= 0L && offset <= size - length)
                val section = ByteArray(length)
                java.io.RandomAccessFile(book, "r").use { file ->
                    check(file.length() == size && WebTransfers.revision(book, android.system.Os.fstat(file.fd)) == data.getString("revision"))
                    file.seek(offset)
                    file.readFully(section)
                }
                response.put("data", android.util.Base64.encodeToString(section, android.util.Base64.NO_WRAP))
            }
            "downloadFiles" -> {
                val ids = data.getJSONArray("ids")
                require(ids.length() <= 128)
                val items = JSONArray()
                val transfers = files(profile)
                for (index in 0 until ids.length()) {
                    val id = ids.getString(index)
                    val file = runCatching { transfers.resolve(id) }.getOrNull() ?: continue
                    val version = runCatching { WebTransfers.revision(file) }.getOrNull() ?: continue
                    items.put(JSONObject().put("id", id).put("fileName", file.name).put("receivedBytes", file.length())
                        .put("revision", version)
                        .put("playableInClient", WebTransfers.playable(file)).put("readableInClient", WebTransfers.readable(file)))
                }
                response.put("items", items)
            }
            "downloads" -> response.put("items", transfers[profile]?.items() ?: JSONArray())
            "forgetDownload" -> transfers[profile]?.forget(id)
            "deleteDownload" -> files(profile).delete(id, data.getString("revision"))
            "playDownload" -> {
                val media = files(profile).selected(id, data.getString("revision"))
                require(WebTransfers.playable(media))
                present(null, null)
                play(media)
            }
            else -> throw IllegalArgumentException("Invalid web operation")
        }
        return response
    }
}
