package dev.mediamanager.playback

import android.app.Activity
import android.content.Intent
import android.content.pm.ActivityInfo
import android.provider.Settings
import android.graphics.Color
import android.media.AudioManager
import android.media.MediaFormat
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.view.View
import android.view.ViewGroup
import android.view.KeyEvent
import android.view.accessibility.AccessibilityEvent
import android.view.accessibility.AccessibilityManager
import android.webkit.WebView
import androidx.activity.OnBackPressedCallback
import androidx.activity.result.ActivityResultLauncher
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.app.AppCompatActivity
import androidx.core.view.ViewCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.WindowInsetsControllerCompat
import app.tauri.annotation.Command
import app.tauri.annotation.TauriPlugin
import app.tauri.plugin.Invoke
import app.tauri.plugin.JSObject
import app.tauri.plugin.Plugin
import app.tauri.plugin.PluginManager
import java.security.MessageDigest
import java.util.concurrent.Executors
import java.util.concurrent.RejectedExecutionException
import org.json.JSONObject

@TauriPlugin
class PlaybackPlugin(private val host: Activity) : Plugin(host) {
    private var video: PlaybackSurface? = null
    private var documentPicker: ActivityResultLauncher<Intent>? = null
    private var headset: ActivityResultLauncher<Intent>? = null
    private var webHeadset: Invoke? = null
    private var sentToHeadset: Intent? = null
    private var headsetNotice: String? = null
    private val quest3 by lazy { headTracking && (Build.MODEL.equals("Quest 3", true) || Build.DEVICE.equals("eureka", true)) }
    private class LibraryMovie(val sessionId: String, var url: String, val title: String, val layoutKey: String, var expiresAt: Long,
                               val allowsDepth: Boolean, val sourcePluginId: String, val referrer: String, val recovery: String) {
        fun expired() = System.currentTimeMillis() >= expiresAt
        var audio = -1
        var subtitle = -1
        var subtitleSource: String? = null
        var secondarySubtitleSource: String? = null
        var headsetSubtitles: SubtitleState? = null
        var audioDelay = 0.0
        var subtitleDelay = 0.0
        var levels: Bundle? = null
        var clock: QuestStreamLease.Clock? = null
        var failure: String? = null
        val failed get() = failure != null
        var viewFailed = false
    }
    private var network: LibraryMovie? = null
    private var networkView: QuestStreamLease? = null
    private val stopping = mutableListOf<Invoke>()
    private var panel: WebView? = null
    @Volatile private var webStage: WebStage? = null
    private var stageRevision = 0L
    private val main = Handler(Looper.getMainLooper())
    private var expiry: Runnable? = null
    private var networkDeadline = Long.MAX_VALUE
    private var expiredClock: JSObject? = null
    private fun wakeLibrary() {
        panel?.evaluateJavascript("window.dispatchEvent(new Event('quest-playback-clock'))", null)
    }
    private fun clearExpiry() {
        expiry?.let(main::removeCallbacks)
        expiry = null
        networkDeadline = Long.MAX_VALUE
    }
    private fun clearNetwork() {
        clearExpiry()
        expiredClock = null
        network = null
    }
    private fun ownsMovie(args: JSONObject) = network?.sessionId?.let { it == args.optString("sessionId") } ?: args.isNull("sessionId")
    private fun layoutKey() = network?.layoutKey ?: video?.currentDocument()?.toString()
    private fun resetProbe() {
        stereoMode = null
        projectionMode = null
        displayAspect = null
        subtitleTrack = 0
        depthSource = false
        hasPicture = false
        mediaStatsProbed = false
    }
    private val headTracking by lazy { host.packageManager.hasSystemFeature("android.hardware.vr.headtracking") }
    private var pendingChoice: Invoke? = null
    private var selectionError: String? = null
    private var safeAreaPixels: JSONObject? = null
    private var barsHidden = false
    private var lightSurface = false
    private var previousOrientation: Int? = null
    private var originalBrightness: Float? = null
    private val audioManager by lazy { host.getSystemService(AudioManager::class.java) }

    // Use the media stream only for explicit volume controls. Mute and saved decoder
    // settings stay local to the player. Never replay a system volume on opening a file.
    private fun mediaVolume(percent: Double? = null): Int? {
        val manager = audioManager ?: return null
        if (headTracking || manager.isVolumeFixed) return null
        val stream = AudioManager.STREAM_MUSIC
        val low = if (Build.VERSION.SDK_INT >= 28) manager.getStreamMinVolume(stream) else 0
        val high = manager.getStreamMaxVolume(stream)
        if (high <= low) return null
        if (percent != null) {
            require(percent in 0.0..100.0)
            val index = low + kotlin.math.round(percent * (high - low) / 100).toInt()
            if (index != manager.getStreamVolume(stream)) manager.setStreamVolume(stream, index, 0)
        }
        return kotlin.math.round((manager.getStreamVolume(stream) - low) * 100.0 / (high - low)).toInt().coerceIn(0, 100)
    }

    // Keep the system's automatic/manual policy intact. A negative window value
    // means the activity inherits the current system setting and must be restored as-is.
    private fun playerBrightness(percent: Int?): Int? {
        if (headTracking) return null
        val params = host.window.attributes
        if (percent != null && percent in 0..100) {
            if (originalBrightness == null) originalBrightness = params.screenBrightness
            params.screenBrightness = percent / 100f
            host.window.attributes = params
        } else {
            originalBrightness?.let {
                params.screenBrightness = it
                host.window.attributes = params
                originalBrightness = null
            }
        }
        val value = params.screenBrightness.takeIf { it >= 0f } ?: runCatching {
            Settings.System.getInt(host.contentResolver, Settings.System.SCREEN_BRIGHTNESS) / 255f
        }.getOrNull() ?: return null
        return kotlin.math.round(value * 100).toInt().coerceIn(0, 100)
    }

    private fun videoOrientation(value: String?) {
        // Fullscreen is an explicit application request. Leave the user's system
        // auto-rotate preference intact and restore the Activity policy on exit.
        val rotate = value in setOf("landscape", "portrait") && !headTracking &&
            host.resources.configuration.smallestScreenWidthDp in 1..599 &&
            (Build.VERSION.SDK_INT < 24 || (!host.isInMultiWindowMode && !host.isInPictureInPictureMode))
        if (!rotate) {
            val restore = previousOrientation ?: return
            previousOrientation = null
            if (!host.isDestroyed) runCatching { host.requestedOrientation = restore }
            return
        }
        val next = if (value == "landscape") ActivityInfo.SCREEN_ORIENTATION_SENSOR_LANDSCAPE
            else ActivityInfo.SCREEN_ORIENTATION_PORTRAIT
        if (host.requestedOrientation == next) return
        val before = host.requestedOrientation
        runCatching { host.requestedOrientation = next }.onSuccess {
            if (previousOrientation == null) previousOrientation = before
        }
    }
    private val navigationBack = object : OnBackPressedCallback(false) {
        override fun handleOnBackPressed() {
            panel?.evaluateJavascript("window.dispatchEvent(new Event('host-back'))", null)
        }
    }

    private fun applyBars() {
        val bars = WindowCompat.getInsetsController(host.window, host.window.decorView)
        bars.systemBarsBehavior = WindowInsetsControllerCompat.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE
        bars.isAppearanceLightStatusBars = lightSurface
        bars.isAppearanceLightNavigationBars = lightSurface
        if (barsHidden) bars.hide(WindowInsetsCompat.Type.systemBars()) else bars.show(WindowInsetsCompat.Type.systemBars())
    }

    // Both views share a parent. Move the entire playback surface (including
    // subtitles) without replacing its decoder or resizing it as it scrolls.
    @Command fun playbackViewport(invoke: Invoke) {
        host.runOnUiThread {
            try {
                val web = checkNotNull(panel)
                val surface = checkNotNull(video)
                val bounds = invoke.getArgs().optJSONObject("bounds")
                val w = bounds?.getInt("width") ?: ViewGroup.LayoutParams.MATCH_PARENT
                val h = bounds?.getInt("height") ?: ViewGroup.LayoutParams.MATCH_PARENT
                if (surface.layoutParams.width != w || surface.layoutParams.height != h) {
                    surface.layoutParams = surface.layoutParams.apply { width = w; height = h }
                }
                if (bounds == null) {
                    surface.translationX = 0f
                    surface.translationY = 0f
                } else {
                    surface.x = web.x + bounds.getInt("x")
                    surface.y = web.y + bounds.getInt("y")
                }
                invoke.resolve()
            } catch (error: Exception) {
                invoke.reject(error.message ?: error.toString())
            }
        }
    }

    @Command fun hostNavigation(invoke: Invoke) {
        host.runOnUiThread {
            try {
                val args = invoke.getArgs()
                if (host.isDestroyed) throw IllegalStateException("Player window closed")
                val enabled = args.getBoolean("enabled")
                if (enabled && !navigationBack.isEnabled) {
                    // The activity installed Wry's default callback before loading this document.
                    navigationBack.remove()
                    (host as AppCompatActivity).onBackPressedDispatcher.addCallback(host, navigationBack)
                }
                navigationBack.isEnabled = enabled
                val language = args.optString("locale").takeIf { it.isNotBlank() && it.length <= 64 && it != "null" }
                if (PlaybackRenderer.language != language) {
                    PlaybackRenderer.language = language
                    video?.setDocumentLabel(PlaybackRenderer.localMedia(host))
                }
                lightSurface = args.getBoolean("light")
                barsHidden = args.getBoolean("hidden")
                videoOrientation(if (barsHidden) args.optString("orientation") else null)
                applyBars()
                panel?.let { ViewCompat.requestApplyInsets(it) }
                val result = JSObject()
                playerBrightness(args.optInt("brightness", -1))?.let { result.put("brightness", it) }
                invoke.resolve(result)
            } catch (error: Exception) {
                invoke.reject(error.message ?: error.toString())
            }
        }
    }

    override fun onResume(activity: AppCompatActivity) {
        if (activity === host) {
            expireIfDue()
            applyBars()
            panel?.let { ViewCompat.requestApplyInsets(it) }
        }
    }
    @Volatile private var documentRevision = 0L
    private val accessibility by lazy { host.getSystemService(AccessibilityManager::class.java) }
    private var restoredPanel: WebView? = null
    private var restoredRevision = -1L
    private var restoredControlsReady = false
    private val readerChanged = AccessibilityManager.AccessibilityStateChangeListener { enabled ->
        if (enabled) announceRestoredControls()
    }
    private val explorationChanged = AccessibilityManager.TouchExplorationStateChangeListener { enabled ->
        if (enabled) announceRestoredControls()
    }

    private fun announceRestoredControls() {
        val view = restoredPanel ?: return
        val reader = accessibility ?: return
        if (view !== panel || !reader.isEnabled || !view.isAttachedToWindow || host.isDestroyed) return
        val revision = restoredRevision
        if (revision != documentRevision || !restoredControlsReady) return
        // Start building the virtual tree while the attaching service is
        // connected, before waiting for a frame from the replacement renderer.
        view.accessibilityNodeProvider
        view.postVisualStateCallback(revision, object : WebView.VisualStateCallback() {
            override fun onComplete(requestId: Long) {
                if (requestId != documentRevision || view !== restoredPanel || view !== panel ||
                    !view.isAttachedToWindow || host.isDestroyed || !reader.isEnabled) return
                val parent = view.parent as? ViewGroup ?: return
                if (reader.isTouchExplorationEnabled && !view.hasFocus()) view.requestFocus()
                // Chromium can finish initializing the provider with this frame.
                view.accessibilityNodeProvider
                parent.notifySubtreeAccessibilityStateChanged(view, view, AccessibilityEvent.CONTENT_CHANGE_TYPE_SUBTREE)
            }
        })
    }

    private fun clearRestoredPanel() {
        if (restoredPanel != null) {
            accessibility?.removeAccessibilityStateChangeListener(readerChanged)
            accessibility?.removeTouchExplorationStateChangeListener(explorationChanged)
        }
        restoredPanel = null
        restoredRevision = -1L
        restoredControlsReady = false
    }
    private var stereoMode: String? = null
    private var projectionMode: String? = null
    private var displayAspect: Double? = null
    private var subtitleTrack = 0
    private var hasPicture = false
    private var mediaStatsProbed = false
    private var depthSource = false
    private var preparingDepth = false
    private val headsetIO = Executors.newSingleThreadExecutor()
    private val depthDevice by lazy {
        headsetIO.submit<Boolean> {
            try { QuestActivity.supportsDepth() }
            catch (_: LinkageError) { false }
        }
    }
    private val computeInfo by lazy {
        headsetIO.submit<String> {
            try { QuestActivity.computeCapabilities() }
            catch (error: LinkageError) { "Vulkan compute query unavailable: " + error.message }
        }
    }
    private val layoutDatabase by lazy { host.getDatabasePath("mediamanager.sqlite3").absolutePath }
    private var savedLayout: JSONObject? = null
    private var layoutPending = false
    private val savedDocumentKey = "dev.mediamanager.playback.document"

    private fun readLayout(key: String) {
        savedLayout = null
        layoutPending = headTracking
        if (!headTracking || headsetIO.isShutdown) {
            layoutPending = false
            return
        }
        val revision = documentRevision
        try {
            headsetIO.execute {
                val result = runCatching { HeadsetLayouts.read(layoutDatabase, key).takeUnless { it == "null" }?.let(::JSONObject) }
                host.runOnUiThread {
                    if (revision == documentRevision && layoutKey() == key) {
                        layoutPending = false
                        savedLayout = result.getOrNull()
                        if (result.isFailure) headsetNotice = "layout-read"
                    }
                }
            }
        } catch (_: RejectedExecutionException) {
            layoutPending = false
        }
    }

    override fun load(webView: WebView) {
        if (webView !== panel) {
            clearRestoredPanel()
            videoOrientation(null)
            playerBrightness(null)
            closeWebStage()
        }
        panel = webView
        if (headTracking) webView.setOnKeyListener { _, key, event ->
            if (key != KeyEvent.KEYCODE_BUTTON_B || !navigationBack.isEnabled) false else {
                if (event.action == KeyEvent.ACTION_UP && !event.isCanceled) navigationBack.handleOnBackPressed()
                true
            }
        }
        webView.setBackgroundColor(Color.TRANSPARENT)
        webView.post {
            val parent = webView.parent as? ViewGroup ?: return@post
            if (host.isDestroyed || video != null) return@post
            parent.setBackgroundColor(Color.BLACK)
            val surface = PlaybackSurface(host, Build.HARDWARE in setOf("ranchu", "goldfish", "cuttlefish"))
            surface.setBeforeSurfaceResume(::expireIfDue)
            surface.setDocumentLabel(PlaybackRenderer.localMedia(host))
            surface.importantForAccessibility = View.IMPORTANT_FOR_ACCESSIBILITY_NO_HIDE_DESCENDANTS
            webView.importantForAccessibility = View.IMPORTANT_FOR_ACCESSIBILITY_YES
            parent.addView(surface, parent.indexOfChild(webView), ViewGroup.LayoutParams(-1, -1))
            video = surface
            val registry = (host as AppCompatActivity).savedStateRegistry
            val restored = registry.consumeRestoredStateForKey(savedDocumentKey)
            @Suppress("DEPRECATION")
            sentToHeadset = restored?.getParcelable<Intent>("immersiveMovie")
            restored?.getString("uri")?.let { document ->
                val uri = Uri.parse(document)
                surface.openDocument(uri, restored.getInt("audioTrack", -1), restored.getInt("flatSubtitleTrack", -1),
                    restored.getDouble("audioDelay"), restored.getDouble("subtitleDelay"), restored.getBundle("playbackLevels"))
                surface.restoreDocumentSubtitles(restored.getBundle("subtitleState"))
                surface.seek(restored.getDouble("time"))
                surface.setPaused(restored.getBoolean("paused"))
                documentRevision++
                readLayout(uri.toString())
                restoredPanel = webView
                restoredRevision = documentRevision
                accessibility?.addAccessibilityStateChangeListener(readerChanged)
                accessibility?.addTouchExplorationStateChangeListener(explorationChanged)
            }
            registry.registerSavedStateProvider(savedDocumentKey) {
                Bundle().apply {
                    // H-04: Skip invalid or failed documents instead of throwing during Activity state save.
                    if (sentToHeadset != null) putParcelable("immersiveMovie", sentToHeadset)
                    else runCatching {
                        surface.currentDocument()?.let { document ->
                            val paused = surface.status().getBoolean("paused")
                            putString("uri", document.toString())
                            putDouble("time", surface.currentTime())
                            putBoolean("paused", paused)
                            putInt("audioTrack", surface.preferredAudioTrack())
                            putInt("flatSubtitleTrack", surface.preferredSubtitleTrack())
                            putBundle("subtitleState", surface.subtitleState())
                            putBundle("playbackLevels", surface.playbackLevels())
                            putDouble("audioDelay", surface.preferredAudioDelayMs())
                            putDouble("subtitleDelay", surface.preferredSubtitleDelayMs())
                        }
                    }
                }
            }
            // The registry can deliver a result saved while DocumentsUI was in front of a reclaimed process.
            documentPicker = (host as AppCompatActivity).activityResultRegistry.register(
                "dev.mediamanager.playback.openDocument", ActivityResultContracts.StartActivityForResult()
            ) { result ->
                val request = pendingChoice
                pendingChoice = null
                try {
                    if (result.resultCode == Activity.RESULT_OK) {
                        val uri = result.data?.data ?: throw IllegalStateException("The picker returned no document")
                        surface.openDocument(uri)
                        documentRevision++
                        clearNetwork()
                        resetProbe()
                        headsetNotice = null
                        readLayout(uri.toString())
                    }
                    request?.resolve()
                } catch (error: Exception) {
                    val message = error.message ?: error.toString()
                    selectionError = message
                    request?.reject(message)
                }
            }
            if (headTracking) {
                headset = (host as AppCompatActivity).activityResultRegistry.register("dev.mediamanager.playback.headset",
                    ActivityResultContracts.StartActivityForResult()) { result ->
                    val webRequest = webHeadset
                    if (webRequest != null) {
                        webHeadset = null
                        webStage?.endScreen()
                        val failure = result.data?.getStringExtra("error")
                        if (failure != null || result.resultCode != Activity.RESULT_OK) {
                            webRequest.reject(failure ?: "The headset display was interrupted")
                        } else webRequest.resolve()
                        return@register
                    }
                    val data = result.data?.takeIf { it.data != null } ?: sentToHeadset
                    sentToHeadset = null
                    try {
                        if (data != null) restoreHeadsetMovie(surface, data)
                        headsetNotice = data?.getStringExtra("error")?.takeIf { it.isNotBlank() }?.let { "immersive-failed" }
                    } catch (_: Exception) { headsetNotice = "restore-failed" }
                }
            }
            // Keep the WebView, accessibility nodes and video in the same window coordinate space.
            // Older WebViews do not expose system bars or cutouts through CSS safe-area insets.
            ViewCompat.setOnApplyWindowInsetsListener(webView) { view, insets ->
                val system = insets.getInsets(WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout())
                val bars = insets.displayCutout?.waterfallInsets?.let { curve ->
                    androidx.core.graphics.Insets.max(system, curve)
                } ?: system
                val origin = IntArray(2)
                view.getLocationInWindow(origin)
                val root = view.rootView
                safeAreaPixels = JSONObject().apply {
                    put("left", (bars.left - origin[0]).coerceAtLeast(0))
                    put("top", (bars.top - origin[1]).coerceAtLeast(0))
                    put("right", (bars.right - (root.width - origin[0] - view.width)).coerceAtLeast(0))
                    put("bottom", (bars.bottom - (root.height - origin[1] - view.height)).coerceAtLeast(0))
                }
                val ime = insets.getInsets(WindowInsetsCompat.Type.ime())
                val keyboard = (ime.bottom - (root.height - origin[1] - view.height)).coerceAtLeast(0)
                val detail = JSONObject(safeAreaPixels.toString()).put("keyboard", keyboard)
                if (webView === panel) webView.evaluateJavascript(
                    "window.dispatchEvent(new CustomEvent('host-insets-changed',{detail:$detail}))", null)
                ViewCompat.onApplyWindowInsets(view, insets)
            }
            webView.addOnLayoutChangeListener { view, l, t, r, b, oldL, oldT, oldR, oldB ->
                if (l != oldL || t != oldT || r != oldR || b != oldB) ViewCompat.requestApplyInsets(view)
            }
            ViewCompat.requestApplyInsets(webView)
        }
    }

    override fun onWebViewHistoryChanged(webView: WebView) {
        val activity = webView.context as? AppCompatActivity ?: return
        if (activity === host || !host.isDestroyed || activity.isDestroyed) return
        // Wry rebuilt the WebView in a new Activity. Its document picker and native Surface need the same owner.
        val registration = handle ?: return
        PluginManager.load(webView, registration.name, PlaybackPlugin(activity), registration.config)
    }

    private fun withVideo(invoke: Invoke, action: (PlaybackSurface) -> JSObject?) {
        host.runOnUiThread {
            try {
                val surface = video ?: throw IllegalStateException("The Android video surface is unavailable")
                expireIfDue()
                invoke.resolve(action(surface))
            } catch (error: Exception) {
                invoke.reject(error.message ?: error.toString())
            }
        }
    }

    private fun restoreHeadsetMovie(surface: PlaybackSurface, data: Intent) {
        val uri = data.data ?: return
        surface.openDocument(uri, data.getIntExtra("audioTrack", -1), data.getIntExtra("flatSubtitleTrack", -1),
            data.getDoubleExtra("audioDelay", 0.0), data.getDoubleExtra("subtitleDelay", 0.0), data.getBundleExtra("playbackLevels"))
        surface.restoreDocumentSubtitles(data.getBundleExtra("subtitleState"))
        documentRevision++
        resetProbe()
        readLayout(uri.toString())
        surface.seek(data.getDoubleExtra("position", 0.0))
        surface.setPaused(data.getBooleanExtra("paused", true))
    }

    @Command
    fun chooseFile(invoke: Invoke) {
        host.runOnUiThread {
            if (sentToHeadset != null || networkView != null) { invoke.reject("Return from headset view first"); return@runOnUiThread }
            if (pendingChoice != null) { invoke.reject("A document picker is already open"); return@runOnUiThread }
            val intent = Intent(Intent.ACTION_OPEN_DOCUMENT).apply {
                addCategory(Intent.CATEGORY_OPENABLE)
                type = if (invoke.getArgs().optBoolean("audioOnly", false)) "audio/*" else "*/*"
                addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
            }
            try {
                val picker = documentPicker ?: throw IllegalStateException("The document picker is unavailable")
                selectionError = null
                pendingChoice = invoke
                picker.launch(intent)
            } catch (error: Exception) {
                pendingChoice = null
                invoke.reject(error.message ?: error.toString())
            }
        }
    }

    @Command fun fingerprint(invoke: Invoke) {
        host.runOnUiThread {
            try {
                val surface = requireNotNull(video)
                val uri = requireNotNull(surface.currentDocument()) { "Select a local document" }
                val revision = invoke.getArgs().getLong("revision")
                require(revision > 0 && surface.status().optLong("trackRevision") == revision) { "The selected media has changed" }
                headsetIO.execute {
                    try {
                        val result = JSObject()
                        val digest = MessageDigest.getInstance("MD5")
                        requireNotNull(host.contentResolver.openAssetFileDescriptor(uri, "r")).use { descriptor ->
                            if (descriptor.length >= 0) result.put("fileSizeBytes", descriptor.length)
                            descriptor.createInputStream().use { input ->
                                val buffer = ByteArray(64 * 1024)
                                var remaining = 16 * 1024 * 1024
                                while (remaining > 0) {
                                    val count = input.read(buffer, 0, minOf(remaining, buffer.size))
                                    if (count < 0) break
                                    digest.update(buffer, 0, count)
                                    remaining -= count
                                }
                            }
                        }
                        result.put("prefixMd5", digest.digest().joinToString("") { "%02x".format(it) })
                        invoke.resolve(result)
                    } catch (error: Exception) { invoke.reject(error.message ?: "Cannot read the selected document") }
                }
            } catch (error: Exception) { invoke.reject(error.message ?: "Cannot read the selected document") }
        }
    }

    private fun closeWebStage() {
        stageRevision++
        webStage?.shutdown()
        webStage = null
    }

    @Command fun webProxySupport(invoke: Invoke) {
        host.runOnUiThread {
            invoke.resolve(JSObject().apply { put("supported", WebStageProxy.supported()) })
        }
    }

    @Command fun refreshWebProxy(invoke: Invoke) {
        host.runOnUiThread {
            WebStageProxy.refresh { success ->
                if (success) invoke.resolve() else {
                    closeWebStage()
                    invoke.reject("Cannot update browser proxy")
                }
            }
        }
    }

    @Command fun webEngine(invoke: Invoke) {
        host.runOnUiThread {
            try {
                val request = invoke.getArgs()
                when (request.getString("operation")) {
                    "capabilities" -> {
                        check(!host.packageManager.hasSystemFeature("android.software.leanback")) { "Web workspaces unavailable on TV" }
                        val capabilities = WebStage.capabilities()
                        if (!quest3 || headset == null) invoke.resolve(capabilities)
                        else {
                            val probe = depthDevice
                            headsetIO.execute {
                                val available = runCatching { probe.get() }.getOrDefault(false)
                                host.runOnUiThread {
                                    invoke.resolve(capabilities.apply {
                                        put("webHeadset", true)
                                        put("webDepth", available)
                                    })
                                }
                            }
                        }
                    }
                    "webHeadset" -> launchWebHeadset(invoke, request)
                    "clearWebData" -> requireNotNull(webStage) { "Web stage closed" }.clearData(request) { invoke.resolve() }
                    "scriptExchange" -> requireNotNull(webStage) { "Web stage closed" }.exchange(request) { invoke.resolve(it) }
                    "begin" -> {
                        check(!host.packageManager.hasSystemFeature("android.software.leanback"))
                        val scope = request.getString("scope")
                        require(scope.isNotBlank() && scope.length <= 512)
                        val owner = request.getLong("filterOwner")
                        closeWebStage()
                        val revision = stageRevision
                        WebStageProxy.refresh { success ->
                            try {
                                check(success) { "Cannot update browser proxy" }
                                check(!host.isDestroyed && stageRevision == revision) { "Web stage closed" }
                                webStage = WebStage(host, requireNotNull(panel), scope, owner)
                                invoke.resolve()
                            } catch (error: Exception) { invoke.reject(error.message ?: "Cannot open web stage") }
                        }
                    }
                    "shutdown" -> {
                        closeWebStage()
                        invoke.resolve()
                    }
                    else -> {
                        val stage = requireNotNull(webStage) { "Web stage closed" }
                        invoke.resolve(stage.handle(request) { file ->
                            requireNotNull(video).open(file.absolutePath)
                            documentRevision++
                            clearNetwork()
                            resetProbe()
                            selectionError = null
                            headsetNotice = null
                        })
                    }
                }
            } catch (failure: Exception) { invoke.reject(failure.message ?: failure.toString()) }
        }
    }

    private fun launchWebHeadset(invoke: Invoke, data: JSONObject) {
        val stage = requireNotNull(webStage) { "Web stage closed" }
        val launcher = requireNotNull(headset) { "Headset unavailable" }
        check(quest3 && webHeadset == null && networkView == null && sentToHeadset == null && !preparingDepth)
        val width = data.getInt("width")
        val height = data.getInt("height")
        val layout = data.getJSONObject("layout")
        val projection = listOf("flat", "cylinder").indexOf(layout.getString("projection"))
        val metres = layout.getDouble("widthMetres")
        val distance = layout.getDouble("distanceMetres")
        val arc = layout.getDouble("arcDegrees")
        val convergence = layout.optDouble("convergenceDegrees", 0.0)
        val subtitles = if (layout.isNull("subtitleDistanceMetres")) 0.0 else layout.getDouble("subtitleDistanceMetres")
        require(projection >= 0 && layout.getString("packing") == "mono" && width in 160..3840 && height in 90..2160 &&
            width % 2 == 0 && height % 2 == 0 && metres in 0.6..6.0 && distance in 0.5..6.0 && arc in 20.0..160.0 &&
            convergence in -2.0..2.0 && (subtitles == 0.0 || subtitles in 0.5..6.0)) { "Invalid web screen geometry" }
        val request = Intent(host, QuestActivity::class.java)
            .putExtra("controlLabels", layout.optJSONObject("controlLabels")?.toString()?.takeIf { it.length <= 8192 })
            .putExtra("width", width).putExtra("height", height).putExtra("projection", projection)
            .putExtra("widthMetres", metres.toFloat()).putExtra("distanceMetres", distance.toFloat())
            .putExtra("arcDegrees", arc.toFloat()).putExtra("subtitleDistanceMetres", subtitles.toFloat())
            .putExtra("surroundings", layout.optBoolean("surroundings", false))
            .putExtra("swapEyes", layout.optBoolean("swapEyes", false)).putExtra("convergenceDegrees", convergence.toFloat())
        fun launch() {
            check(!host.isDestroyed && webStage === stage && webHeadset == null && networkView == null && sentToHeadset == null)
            webHeadset = invoke
            try { stage.launchScreen(data, request) { launcher.launch(it) } }
            catch (failure: Exception) { webHeadset = null; throw failure }
        }
        val descriptor = layout.optJSONObject("depth")
        if (descriptor == null) { launch(); return }
        val strength = descriptor.getDouble("strength")
        require(strength > 0 && strength <= 1)
        val device = depthDevice
        preparingDepth = true
        headsetIO.execute {
            val files = runCatching {
                check(device.get()) { "Spatial depth is unavailable on this device" }
                val plugin = DepthPluginAssets.resolve(host.assets::open, descriptor)
                require(plugin.acceptsSource(width, height, width.toDouble() / height)) { "Unsupported web video aspect ratio" }
                DepthModelFiles.install(host.noBackupFilesDir, host.assets::open, plugin, NativeNetworkProxy::connect) { host.isDestroyed || webStage !== stage }
            }
            host.runOnUiThread {
                preparingDepth = false
                try {
                    QuestActivity.configureDepth(request, files.getOrThrow(), MediaFormat.COLOR_STANDARD_BT709,
                        MediaFormat.COLOR_RANGE_FULL, data.optInt("periodUs", 33333).coerceIn(8333, 100000), strength.toFloat())
                    launch()
                } catch (error: Exception) { invoke.reject(error.message ?: "Cannot prepare spatial depth") }
            }
        }
    }

    @Command fun qualityNetwork(invoke: Invoke) {
        invoke.resolve(JSObject().apply { put("network", PlaybackSurface.qualityNetwork(host)) })
    }

    @Command fun status(invoke: Invoke) = withVideo(invoke) {
        selectionError?.let { message -> throw IllegalStateException(message) }
        val movie = network
        val flat = it.status()
        val levels = flat.optJSONObject("levels")
        if (levels != null && !levels.isNull("volume")) {
            runCatching { mediaVolume() }.getOrNull()?.let { volume -> levels.put("volume", volume) }
        }
        if (restoredPanel != null) {
            if (restoredRevision != documentRevision) clearRestoredPanel()
            else if (!restoredControlsReady && flat.optLong("trackRevision") > 0 &&
                invoke.getArgs().optLong("mountedControls", -1L) == restoredRevision) {
                restoredControlsReady = true
                announceRestoredControls()
            }
        }
        if (networkView == null && movie != null && !movie.failed && movie.clock?.ended == false && flat.optLong("trackRevision") > 0) {
            movie.clock = null
        }
        val remoteClock = networkView?.clock() ?: movie?.clock
        JSObject(flat.toString()).apply {
            if (headTracking) put("headsetPanel", true)
            if (quest3) put("videoLimits", JSONObject().apply {
                put("videoCodecs", org.json.JSONArray(listOf("hevc", "av1", "vp9", "h264")))
                put("maxWidth", 8192); put("maxHeight", 8192); put("maxFrameRate", 60); put("maxBitDepth", 10)
            })
            if (remoteClock != null && movie != null) {
                put("title", movie.title)
                put("time", remoteClock.time); put("duration", remoteClock.duration)
                put("subtitleRows", remoteClock.subtitleRows)
                put("paused", remoteClock.paused); put("ended", remoteClock.ended); put("seekable", true)
            }
            if (movie != null) {
                put("libraryMovieActive", true)
                put("headsetViewFailed", movie.viewFailed)
                movie.headsetSubtitles?.let { pair ->
                    put("headsetSubtitles", JSONObject().apply {
                        put("primary", pair.primary); put("secondary", pair.secondary)
                        put("primaryDelay", pair.primaryDelay); put("secondaryDelay", pair.secondaryDelay)
                        put("layout", pair.layout)
                    })
                }
            }
            expiredClock?.let { clock ->
                put("time", clock.getDouble("time")); put("duration", clock.getDouble("duration"))
                put("paused", clock.getBoolean("paused")); put("ended", clock.getBoolean("ended"))
                put("networkPlaybackError", "expired")
            }
            if (movie?.failed == true) put("networkPlaybackError", movie.failure)
            else if (movie?.expired() == true && remoteClock?.ended != true) put("networkPlaybackError", "expired")
            val available = headset != null && (it.currentDocument() != null ||
                (movie != null && networkView == null && !movie.failed && !movie.expired() && optLong("trackRevision") > 0 && optBoolean("seekable")))
            safeAreaPixels?.let { area -> put("safeAreaPixels", area) }
            put("keepControlsVisible", accessibility?.isTouchExplorationEnabled == true)
            if (restoredPanel != null) {
                // Some replacement WebViews expose a named, focusable parent as one
                // node even when the child buttons are visible. Keep them separate
                // for this document, including services attached after acknowledgement.
                put("separateHeaderControls", true)
                if (!restoredControlsReady) put("restoredDocument", restoredRevision)
            }
            put("immersiveAvailable", available)
            put("immersiveActive", sentToHeadset != null || networkView != null)
            if (available) {
                put("documentRevision", documentRevision)
                put("layoutPending", layoutPending)
                savedLayout?.let { layout -> put("savedLayout", layout) }
                if (!mediaStatsProbed && optDouble("duration", 0.0) > 0) {
                    val stats = org.json.JSONObject(it.statistics())
                    if (!stats.isNull("hevcViews")) stereoMode = "mv-hevc-" + stats.getString("hevcViews")
                    else if (!stats.isNull("mvcViews")) stereoMode = "mvc-" + stats.getString("mvcViews")
                    else if (!stats.isNull("stereoMode")) stereoMode = stats.getString("stereoMode")
                    if (!stats.isNull("projection")) projectionMode = stats.getString("projection")
                    displayAspect = stats.optDouble("displayAspect").takeIf { ratio -> ratio.isFinite() && ratio > 0 }
                    depthSource = movie?.allowsDepth != false && supportsDepthSource(stats)
                    subtitleTrack = stats.optInt("subtitleTrack", 0)
                    hasPicture = stats.optInt("width") > 0 && stats.optInt("height") > 0
                    mediaStatsProbed = hasPicture && !stats.isNull("transfer")
                }
                if (movie != null) put("immersiveAvailable", hasPicture)
                stereoMode?.let { mode -> put("stereoMode", mode) }
                projectionMode?.let { mode -> put("projectionMode", mode) }
                displayAspect?.let { ratio -> put("displayAspect", ratio) }
                put("hasSubtitles", subtitleTrack > 0 || (it.subtitleState()?.getInt("secondary") ?: 0) > 0)
                put("spatialDepthAvailable", mediaStatsProbed && depthSource && depthDevice.isDone && depthDevice.get())
            }
            headsetNotice?.let { message -> put("notice", message) }
        }
    }
    @Command fun saveHeadsetLayout(invoke: Invoke) {
        host.runOnUiThread {
            val key = layoutKey()
            val args = invoke.getArgs()
            val revision = args.optLong("documentRevision", -1)
            if (headset == null || key == null || networkView != null || !ownsMovie(args) || revision != documentRevision) {
                invoke.reject("The selected headset movie has changed")
                return@runOnUiThread
            }
            val layout: JSONObject? = if (args.isNull("layout")) {
                null
            } else {
                args.optJSONObject("layout") ?: run {
                    invoke.reject("Invalid headset layout payload")
                    return@runOnUiThread
                }
            }
            if (headsetIO.isShutdown) {
                invoke.reject("Playback activity is closing")
                return@runOnUiThread
            }
            try {
                headsetIO.execute {
                    val result = runCatching { HeadsetLayouts.write(layoutDatabase, key, layout?.toString() ?: "null") }
                    host.runOnUiThread {
                        result.fold(onSuccess = {
                            if (revision == documentRevision && layoutKey() == key) savedLayout = layout
                            invoke.resolve()
                        }, onFailure = { invoke.reject("Could not save the headset layout: " + it.message) })
                    }
                }
            } catch (_: RejectedExecutionException) {
                invoke.reject("Playback activity is closing")
            }
        }
    }

    private fun supportsDepthSource(info: JSONObject): Boolean {
        val width = info.optInt("width")
        val height = info.optInt("height")
        val fps = info.optDouble("sourceFps")
        return width > 0 && height > 0 && !PlaybackSurface.hasDolbyVision(info) &&
            kotlin.math.abs(info.optDouble("displayAspect") - width.toDouble() / height) < 0.01 &&
            info.optInt("rotation") == 0 && fps.isFinite() && fps >= 1 && info.optBoolean("seekable") &&
            info.optString("hardwareDecoder").startsWith("mediacodec") && info.isNull("hevcViews") && info.isNull("mvcViews") &&
            (info.isNull("stereoMode") || info.optString("stereoMode") in setOf("mono", "no")) &&
            (info.isNull("projection") || info.optString("projection") == "rectilinear") &&
            info.optString("transfer") in setOf("bt.1886", "srgb", "bt.709", "gamma1.8", "gamma2.0", "gamma2.2", "gamma2.4", "gamma2.6", "gamma2.8")
    }

    @Command fun enterImmersive(invoke: Invoke) {
        host.runOnUiThread {
            if (preparingDepth) { invoke.reject("The depth model is being prepared"); return@runOnUiThread }
            val args = invoke.getArgs()
            if (args.isNull("depth")) { launchImmersive(invoke, null); return@runOnUiThread }
            val movie = network
            val key = layoutKey()
            val revision = documentRevision
            try {
                val descriptor = args.getJSONObject("depth")
                val strength = descriptor.getDouble("strength")
                val info = JSONObject(requireNotNull(video).statistics())
                require(headset != null && key != null && ownsMovie(args) && movie?.allowsDepth != false && movie?.expired() != true && movie?.failed != true &&
                    networkView == null && sentToHeadset == null && args.optLong("documentRevision", -1) == revision &&
                    strength > 0 && strength <= 1 && args.optString("packing") == "mono" &&
                    args.optString("projection") in setOf("flat", "cylinder") && depthDevice.isDone && depthDevice.get() &&
                    supportsDepthSource(info)) { "Depth playback requires a supported SDR mono movie" }
                preparingDepth = true
                headsetIO.execute {
                    val files = runCatching {
                        val plugin = DepthPluginAssets.resolve(host.assets::open, descriptor)
                        require(plugin.acceptsSource(info.getInt("width"), info.getInt("height"), info.getDouble("displayAspect"))) {
                            "The selected model does not support this picture aspect ratio"
                        }
                        DepthModelFiles.install(host.noBackupFilesDir, host.assets::open, plugin, NativeNetworkProxy::connect) {
                            host.isDestroyed || revision != documentRevision || movie?.expired() == true
                        }
                    }
                    host.runOnUiThread {
                        preparingDepth = false
                        if (host.isDestroyed || revision != documentRevision || layoutKey() != key || movie?.expired() == true)
                            invoke.reject("The selected headset movie has changed")
                        else files.fold(onSuccess = { launchImmersive(invoke, it) },
                            onFailure = { invoke.reject("Could not prepare the depth model: " + it.message) })
                    }
                }
            } catch (error: Exception) {
                preparingDepth = false
                invoke.reject(error.message ?: error.toString())
            }
        }
    }

    private fun launchImmersive(invoke: Invoke, depth: DepthModelFiles?) = withVideo(invoke) { surface ->
        val launcher = headset ?: throw IllegalStateException("Headset playback is unavailable")
        val uri = surface.currentDocument()
        val movie = network
        check(uri != null || (movie != null && !movie.expired() && !movie.failed)) { "Choose an authorized video" }
        check(sentToHeadset == null && networkView == null) { "Headset playback is already open" }
        val info = org.json.JSONObject(surface.statistics())
        require(info.optInt("width") > 0 && info.optInt("height") > 0 && info.optBoolean("seekable")) {
            "Choose a seekable video with known dimensions"
        }
        val dolbyVision = PlaybackSurface.hasDolbyVision(info)
        val toneMap = dolbyVision || info.optString("transfer") in setOf("pq", "hlg")
        val args = invoke.getArgs()
        require(ownsMovie(args) && args.optLong("documentRevision", if (movie == null) documentRevision else -1) == documentRevision) { "The selected headset movie has changed" }
        val projection = listOf("flat", "cylinder", "180", "360", "fisheye", "cubemap", "eac", "cubemap-1x6").indexOf(args.getString("projection"))
        val packing = listOf("mono", "full-sbs", "half-sbs", "full-tab", "half-tab").indexOf(args.getString("packing"))
        require(projection >= 0 && packing >= 0) { "Unknown immersive video layout" }
        val hevc = !info.isNull("hevcViews") && packing != 0
        val mvc = !info.isNull("mvcViews") && packing != 0
        val multiview = hevc || mvc
        require(!multiview || packing == 1) { "Select both decoded views or the primary eye" }
        val width = Math.multiplyExact(info.getInt("width"), if (multiview) 2 else 1)
        val widthMetres = args.getDouble("widthMetres")
        val distanceMetres = args.getDouble("distanceMetres")
        val arcDegrees = args.getDouble("arcDegrees")
        val lensDegrees = args.optDouble("lensDegrees", 180.0)
        val lensModel = args.optString("lensModel", "equidistant")
        if (projection == 4) {
            val maximum = when (lensModel) {
                "rf52" -> 190.0
                "mkx200" -> 200.0
                "equidistant", "mkx22", "vrca220" -> 220.0
                else -> throw IllegalArgumentException("Unknown fisheye lens model")
            }
            require(lensDegrees in 180.0..maximum) { "The chosen field of view exceeds the lens coverage" }
        }
        val padding = if (projection == 5 && info.optString("projection") == "cubemap") info.optLong("cubePadding", 0) else 0
        val eyeWidth = width / (if (packing == 1 || packing == 2) 2 else 1)
        val eyeHeight = info.getInt("height") / (if (packing == 3 || packing == 4) 2 else 1)
        require(projection != 5 || (padding >= 0 && 2 * padding < minOf(eyeWidth / 3, eyeHeight / 2))) {
            "The cubemap padding leaves no face pixels"
        }
        val convergenceDegrees = args.optDouble("convergenceDegrees", 0.0)
        val subtitleDistance = if (args.isNull("subtitleDistanceMetres")) 0.0 else args.getDouble("subtitleDistanceMetres")
        val selectedSubtitle = if (subtitleDistance == 0.0) 0 else info.optInt("subtitleTrack", 0)
        val pair = surface.subtitleState()
        val selectedSecondary = if (subtitleDistance == 0.0) 0 else pair?.getInt("secondary") ?: 0
        require(subtitleDistance == 0.0 || (subtitleDistance in 0.5..6.0 && (selectedSubtitle > 0 || selectedSecondary > 0))) {
            "Choose a subtitle track and a distance between 0.5 and 6 metres"
        }
        require(widthMetres in 0.6..6.0 && distanceMetres in 0.5..6.0 && arcDegrees in 20.0..160.0
                && convergenceDegrees in -2.0..2.0) {
            "The screen dimensions are outside the supported range"
        }
        val state = surface.status()
        val paused = state.getBoolean("paused")
        val pose = info.optJSONArray("projectionPose")
        val request = Intent(host, QuestActivity::class.java)
            .putExtra("controlLabels", args.optJSONObject("controlLabels")?.toString()?.takeIf { it.length <= 8192 })
            .putExtra("playbackLevels", surface.playbackLevels())
            .putExtra("duration", state.optDouble("duration", 0.0))
            .putExtra("position", surface.currentTime()).putExtra("paused", paused)
            .putExtra("audioTrack", surface.preferredAudioTrack()).putExtra("flatSubtitleTrack", surface.preferredSubtitleTrack())
            .putExtra("width", width).putExtra("height", info.getInt("height"))
            .putExtra("pixelAspect", info.optDouble("pixelAspect", 1.0).toFloat())
            .putExtra("directVideo", QuestActivity.canUseDirectVideo(info))
            .putExtra("hevcStereo", hevc).putExtra("mvcStereo", mvc)
            .putExtra("toneMap", toneMap)
            .putExtra("dolbyVision", dolbyVision)
            .putExtra("projection", projection).putExtra("packing", packing).putExtra("swapEyes", args.getBoolean("swapEyes"))
            .putExtra("poseYaw", pose?.optDouble(0, 0.0)?.toFloat() ?: 0f)
            .putExtra("posePitch", pose?.optDouble(1, 0.0)?.toFloat() ?: 0f)
            .putExtra("poseRoll", pose?.optDouble(2, 0.0)?.toFloat() ?: 0f)
            .putExtra("widthMetres", widthMetres.toFloat()).putExtra("distanceMetres", distanceMetres.toFloat())
            .putExtra("arcDegrees", arcDegrees.toFloat())
            .putExtra("lensDegrees", lensDegrees.toFloat())
            .putExtra("lensModel", lensModel)
            .putExtra("cubePadding", padding.toInt())
            .putExtra("convergenceDegrees", convergenceDegrees.toFloat())
            .putExtra("subtitleTrack", selectedSubtitle).putExtra("subtitleDistanceMetres", subtitleDistance.toFloat())
            .putExtra("secondarySubtitleTrack", selectedSecondary).putExtra("subtitleState", pair)
            .putExtra("surroundings", args.optBoolean("surroundings", false))
        if (uri != null) request.setData(uri).addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
        if (depth != null) {
            val plugin = depth.plugin
            require(movie?.allowsDepth != false && projection in 0..1 && packing == 0 && supportsDepthSource(info) &&
                plugin.acceptsSource(width, info.getInt("height"), info.getDouble("displayAspect"))) { "The movie no longer supports depth playback" }
            val standard = when (info.optString("colorMatrix")) {
                "bt.709" -> MediaFormat.COLOR_STANDARD_BT709
                "bt.601" -> MediaFormat.COLOR_STANDARD_BT601_NTSC
                "bt.2020-ncl" -> MediaFormat.COLOR_STANDARD_BT2020
                else -> 0
            }
            val range = when (info.optString("colorLevels")) {
                "full" -> MediaFormat.COLOR_RANGE_FULL
                "limited" -> MediaFormat.COLOR_RANGE_LIMITED
                else -> 0
            }
            QuestActivity.configureDepth(request, depth, standard, range,
                Math.round(1000000.0 / info.getDouble("sourceFps")).toInt().coerceAtLeast(1),
                args.getJSONObject("depth").getDouble("strength").toFloat())
        }
        headsetNotice = null
        if (movie != null) {
            val tracks = JSONObject(surface.tracks()).getJSONArray("tracks")
            val audio = (0 until tracks.length()).asSequence().map(tracks::getJSONObject)
                .firstOrNull { it.optString("kind") == "audio" && it.optBoolean("selected") }
            movie.audio = audio?.getInt("id") ?: surface.preferredAudioTrack()
            movie.subtitle = if (movie.subtitleSource != null) 0 else info.optInt("subtitleTrack", 0)
            request.putExtra("audioTrack", movie.audio).putExtra("flatSubtitleTrack", movie.subtitle)
            launchNetworkView(surface, movie, request, state.optLong("trackRevision"))
            return@withVideo null
        }
        // Release the flat decoder and Android window before the OpenXR process opens its own.
        request.putExtra("audioDelay", surface.preferredAudioDelayMs())
            .putExtra("subtitleDelay", surface.preferredSubtitleDelayMs())
        surface.stop()
        sentToHeadset = request
        try { launcher.launch(request) } catch (error: Exception) {
            sentToHeadset = null
            restoreHeadsetMovie(surface, request)
            throw error
        }
        null
    }
    // A flat player may have a short-lived URL without a headset grant.
    // Recheck the wall clock on resume because Handler time excludes deep sleep.
    private fun expireIfDue() {
        val now = System.currentTimeMillis()
        if (now < networkDeadline) return
        val lease = networkView
        // A queued URL does not authorize the headset to keep decoding the
        // old one. Only the Binder clock that collected it moves this timer.
        val collected = lease?.decoderDeadline()
        if (collected != null && collected > now && collected == network?.expiresAt) {
            scheduleExpiry(collected)
            return
        }
        clearExpiry()
        documentRevision++
        network?.failure = "expired"
        if (lease != null) lease.revoke()
        else {
            val surface = video ?: return
            val state = runCatching { surface.finalClock() }.getOrNull() ?: JSONObject()
            val revision = state.optLong("trackRevision")
            val clock = network?.clock?.takeIf { revision == 0L }
                ?: QuestStreamLease.Clock(state.optDouble("time", 0.0), state.optDouble("duration", 0.0),
                    state.optBoolean("paused", true), state.optBoolean("ended"))
            network?.clock = clock
            expiredClock = clockResult(clock).apply { if (revision > 0) put("trackRevision", revision) }
            surface.stop()
        }
        wakeLibrary()
    }

    private fun scheduleExpiry(until: Long) {
        expiry?.let(main::removeCallbacks)
        networkDeadline = until
        val expire = object : Runnable {
            override fun run() {
                if (expiry !== this) return
                val left = until - System.currentTimeMillis()
                // Handler uses uptime. Recheck wall time after a clock
                // correction even if no WebView command or resume follows.
                if (left > 0) main.postDelayed(this, minOf(left, 1000L))
                else expireIfDue()
            }
        }
        expiry = expire
        expire.run()
    }

    @Command fun renewHeadsetStream(invoke: Invoke) = withVideo(invoke) {
        val args = invoke.getArgs()
        val movie = network
        val lease = networkView
        val previous = args.getLong("previous")
        val until = args.getLong("expiresAtMs")
        val url = args.getString("url")
        val subtitle = if (args.isNull("subtitleSource")) null else args.getString("subtitleSource")
        val secondary = if (args.isNull("secondarySubtitleSource")) null else args.getString("secondarySubtitleSource")
        val result = JSObject().apply { put("renewed", false) }
        if (movie == null || lease == null || movie.failed || movie.expired() || !ownsMovie(args) ||
            movie.expiresAt != previous || (movie.subtitleSource == null) != (subtitle == null) ||
            (movie.secondarySubtitleSource == null) != (secondary == null) ||
            !lease.renew(previous, until, url, subtitle, secondary)) return@withVideo result
        // The flat return path must never reopen the address that was just replaced.
        movie.url = url
        movie.subtitleSource = subtitle
        movie.secondarySubtitleSource = secondary
        movie.expiresAt = until
        scheduleExpiry(lease.decoderDeadline())
        result.apply { put("renewed", true) }
    }

    private fun launchNetworkView(surface: PlaybackSurface, movie: LibraryMovie, request: Intent, trackRevision: Long) {
        movie.viewFailed = false
        movie.headsetSubtitles = null
        val source = Bundle().apply {
            putString("url", movie.url)
            putString("sourcePluginId", movie.sourcePluginId)
            putString("localRecovery", movie.recovery)
            putString("mediaReferrer", movie.referrer)
            if (request.getIntExtra("subtitleTrack", 0) > 0) {
                movie.subtitleSource?.let { putString("subtitleSource", it) }
            }
            if (request.getIntExtra("secondarySubtitleTrack", 0) > 0) {
                movie.secondarySubtitleSource?.let { putString("secondarySubtitleSource", it) }
            }
            putDouble("audioDelay", movie.audioDelay)
            putDouble("subtitleDelay", movie.subtitleDelay)
        }
        val initial = QuestStreamLease.Clock(request.getDoubleExtra("position", 0.0), request.getDoubleExtra("duration", 0.0),
            request.getBooleanExtra("paused", true), false)
        // The private Binder owner holds a reference while the headset replaces
        // the flat decoder. Never put the font grant in an Intent or saved state.
        val fonts = surface.retainSubtitleFonts(trackRevision)
        if (fonts != null) source.putString("fontLease", fonts)
        val lease = QuestStreamLease(source, movie.expiresAt, initial, object : QuestStreamLease.Listener {
            private var lastNotification = 0L
            private var paused = initial.paused
            override fun sampled(lease: QuestStreamLease) {
                val clock = lease.clock()
                val now = SystemClock.elapsedRealtime()
                if (now - lastNotification < 1000 && paused == clock.paused && !clock.ended) return
                lastNotification = now
                paused = clock.paused
                main.post { if (networkView === lease) wakeLibrary() }
            }
            override fun finished(lease: QuestStreamLease, outcome: Int) {
                if (fonts != null) PlaybackSurface.releaseFonts(fonts)
                main.post { finishNetworkView(lease, movie, outcome) }
            }
        })
        try {
            surface.stop()
            networkView = lease
            lease.attachTo(request)
            host.startActivity(request)
            // Covers a launch that never reaches the private Activity or dies before it claims the Binder.
            main.postDelayed({
                if (networkView === lease && !lease.claimed()) { movie.failure = "media-open"; lease.revoke() }
            }, 30000)
        } catch (error: RuntimeException) {
            lease.revoke()
            throw IllegalStateException("Could not open headset playback")
        }
    }

    private fun finishNetworkView(lease: QuestStreamLease, movie: LibraryMovie, outcome: Int) {
        if (networkView !== lease) return
        val clock = lease.clock()
        if (network === movie && !clock.ended && !host.isDestroyed) expireIfDue()
        networkView = null
        if (network === movie && !host.isDestroyed) {
            movie.clock = clock
            movie.viewFailed = outcome == QuestStreamLease.VIEW_FAILED
            movie.failure = QuestStreamLease.networkError(outcome) ?: movie.failure
            if (!movie.failed && !clock.ended && movie.expired()) movie.failure = "expired"
            documentRevision++
            if (!movie.failed && !clock.ended) {
                resetProbe()
                try {
                    movie.subtitleSource = null // The library reattaches the selected external track to the new revision.
                    movie.secondarySubtitleSource = null
                    movie.headsetSubtitles = lease.subtitles()
                    requireNotNull(video).openNetwork(movie.url, movie.title, clock.time, clock.paused, false,
                        movie.referrer, movie.sourcePluginId, movie.recovery, movie.audio, movie.subtitle, movie.audioDelay, movie.subtitleDelay, movie.levels)
                    // A return before the next Binder poll can consume the
                    // replacement directly on the flat surface.
                    if (movie.expiresAt != networkDeadline) scheduleExpiry(movie.expiresAt)
                    else expireIfDue()
                    readLayout(movie.layoutKey)
                } catch (error: Exception) {
                    movie.failure = QuestStreamLease.networkError(QuestStreamLease.streamFailure(error))
                    runCatching { video?.stop() }
                }
            }
            if (movie.failed || clock.ended) clearExpiry()
            wakeLibrary()
        }
        stopping.forEachIndexed { index, request -> resolveStop(request, if (index == 0) clockResult(clock) else null) }
        stopping.clear()
    }

    // Tauri wraps a nullable JSObject in PluginResult, which serializes
    // null as {}. Only the no-argument overload returns a JSON null.
    private fun resolveStop(request: Invoke, clock: JSObject?) {
        if (clock == null) request.resolve() else request.resolve(clock)
    }

    private fun clockResult(clock: QuestStreamLease.Clock) = JSObject().apply {
        put("time", clock.time)
        put("duration", clock.duration)
        put("subtitleRows", clock.subtitleRows)
        put("paused", clock.paused)
        put("ended", clock.ended)
    }

    @Command fun tracks(invoke: Invoke) = withVideo(invoke) { JSObject(it.tracks()) }
    @Command fun openNetwork(invoke: Invoke) = withVideo(invoke) { surface ->
        check(sentToHeadset == null && networkView == null && pendingChoice == null) { "The playback surface is in use" }
        val args = invoke.getArgs()
        selectionError = null
        headsetNotice = null
        val url = args.getString("url")
        val title = args.getString("title")
        val protectedContent = args.optBoolean("protectedContent")
        val until = args.optLong("expiresAtMs", Long.MAX_VALUE)
        require(until > System.currentTimeMillis()) { "expired" }
        val grant = args.optJSONObject("headsetMovie")
        val sourcePluginId = args.optString("sourcePluginId", "")
        val recovery = args.optString("localRecovery", "")
        val referrer = args.optString("mediaReferrer", "")
        val movie = if (quest3 && !protectedContent && grant != null) {
            val key = MessageDigest.getInstance("SHA-256").digest(grant.getString("layoutKey").toByteArray())
                .joinToString("") { "%02x".format(it) }
            val sessionId = grant.getString("sessionId")
            require(sessionId.isNotBlank()) { "Missing playback session" }
            LibraryMovie(sessionId, url, title, "library:$key", until, grant.getBoolean("allowsDepth"), sourcePluginId, referrer, recovery)
        } else null
        documentRevision++
        resetProbe()
        surface.openNetwork(url, title, args.getDouble("seconds"), args.getBoolean("paused"), protectedContent,
            referrer, sourcePluginId, recovery)
        clearNetwork()
        network = movie
        if (until != Long.MAX_VALUE) scheduleExpiry(until)
        if (movie != null && !movie.failed) readLayout(movie.layoutKey)
        null
    }
    @Command fun playbackLevel(invoke: Invoke) = withVideo(invoke) { surface ->
        val args = invoke.getArgs()
        val revision = args.getLong("revision")
        val key = args.getString("key")
        val value = args.getDouble("value")
        if (key == "volume") {
            val current = surface.status()
            require(revision > 0 && current.optLong("trackRevision") == revision &&
                current.optJSONObject("levels")?.isNull("volume") == false) { "Volume unavailable" }
            if (runCatching { mediaVolume(value) }.getOrNull() != null) return@withVideo null
        }
        surface.setPlaybackLevel(revision, key, value)
        network?.levels = surface.playbackLevels()
        null
    }
    @Command fun trackDelay(invoke: Invoke) = withVideo(invoke) { surface ->
        val args = invoke.getArgs()
        val subtitle = args.getBoolean("subtitle")
        val milliseconds = args.getDouble("milliseconds")
        surface.setTrackDelay(args.getLong("revision"), subtitle, milliseconds)
        network?.let { if (subtitle) it.subtitleDelay = milliseconds else it.audioDelay = milliseconds }
        null
    }
    @Command fun selectLibraryVideo(invoke: Invoke) = withVideo(invoke) { surface ->
        val args = invoke.getArgs()
        surface.selectLibraryVideo(args.getLong("revision"), args.getString("url"))
        JSObject()
    }

    @Command fun queueMusic(invoke: Invoke) = withVideo(invoke) { surface ->
        val args = invoke.getArgs()
        surface.queueMusic(args.getLong("revision"), args.getString("url"), args.getDouble("gainDb"), args.optString("sourcePluginId", ""))
        JSObject()
    }

    @Command fun loadLibraryAudio(invoke: Invoke) = withVideo(invoke) { surface ->
        val args = invoke.getArgs()
        JSObject().apply { put("value", surface.loadLibraryAudio(args.getLong("revision"), args.getString("url"))) }
    }
    private fun syncSubtitles(surface: PlaybackSurface) {
        val state = surface.subtitleState() ?: return
        subtitleTrack = state.getInt("primary")
        network?.let { movie ->
            movie.subtitleSource = surface.subtitleSource(subtitleTrack)
            movie.secondarySubtitleSource = surface.subtitleSource(state.getInt("secondary"))
            movie.subtitleDelay = state.getDouble("primaryDelay")
            movie.headsetSubtitles = null
        }
    }

    @Command fun subtitleControl(invoke: Invoke) = withVideo(invoke) { surface ->
        val args = invoke.getArgs()
        val id = surface.subtitleControl(args.getLong("revision"), args.getString("request"))
        syncSubtitles(surface)
        JSObject().apply { put("id", id) }
    }
    @Command fun loadRemoteSubtitle(invoke: Invoke) = withVideo(invoke) { surface ->
        val args = invoke.getArgs()
        val id = surface.loadRemoteSubtitle(args.getLong("revision"), args.getString("source"), args.getString("title"), args.getString("language"))
        syncSubtitles(surface)
        JSObject().apply { put("id", id) }
    }
    @Command fun selectRendition(invoke: Invoke) = withVideo(invoke) { surface ->
        val args = invoke.getArgs()
        surface.selectRendition(args.getLong("revision"), args.getInt("id"))
        null
    }
    @Command fun selectTrack(invoke: Invoke) = withVideo(invoke) { surface ->
        val args = invoke.getArgs()
        val subtitle = args.getBoolean("subtitle")
        val revision = args.getLong("revision")
        val id = args.getInt("id")
        require(revision > 0 && id >= 0) { "Invalid playback track selection" }
        surface.selectTrack(revision, subtitle, id)
        if (subtitle) syncSubtitles(surface)
        null
    }
    @Command fun updateForegroundMask(invoke: Invoke) = withVideo(invoke) { surface ->
        val args = invoke.getArgs()
        surface.updateForegroundMask(args.getLong("revision"), args.getString("update"))
        null
    }
    @Command fun playbackFilter(invoke: Invoke) = withVideo(invoke) { surface ->
        val args = invoke.getArgs()
        JSObject().apply { put("value", surface.playbackFilter(args.getLong("revision"), args.getString("request"))) }
    }
    @Command fun timelinePreview(invoke: Invoke) = withVideo(invoke) { surface ->
        val args = invoke.getArgs()
        JSObject().apply { put("value", surface.timelinePreview(args.getLong("revision"), args.getString("request"))) }
    }
    @Command fun setVideoShaders(invoke: Invoke) = withVideo(invoke) { surface ->
        val args = invoke.getArgs()
        surface.setVideoShaders(args.getLong("revision"), args.getString("selection"))
        null
    }
    @Command fun statistics(invoke: Invoke) = withVideo(invoke) { surface ->
        JSObject(surface.statistics()).apply {
            if (headTracking && computeInfo.isDone) put("headsetCompute", computeInfo.get())
        }
    }
    @Command fun seek(invoke: Invoke) = withVideo(invoke) { it.seek(invoke.getArgs().getDouble("seconds")); null }
    @Command fun setPaused(invoke: Invoke) = withVideo(invoke) { it.setPaused(invoke.getArgs().getBoolean("paused")); null }
    @Command fun stop(invoke: Invoke) {
        host.runOnUiThread {
            try {
                selectionError = null
                headsetNotice = null
                documentRevision++
                val lease = networkView
                val movie = network
                val result = if (lease == null) {
                    expiredClock ?: runCatching { video?.finalClock()?.let { JSObject(it.toString()) } }.getOrNull()
                        ?: movie?.clock?.let(::clockResult)
                } else null
                clearNetwork()
                video?.stop()
                if (lease == null) resolveStop(invoke, result)
                else {
                    stopping.add(invoke)
                    lease.revoke()
                }
            } catch (error: Exception) { invoke.reject("Could not stop playback") }
        }
    }

    @Command fun fullscreen(invoke: Invoke) = withVideo(invoke) {
        barsHidden = invoke.getArgs().getBoolean("enabled")
        if (!barsHidden) videoOrientation(null)
        applyBars()
        null
    }

    override fun onDestroy(activity: AppCompatActivity) {
        if (activity === host) {
            clearRestoredPanel()
            navigationBack.remove()
            videoOrientation(null)
            playerBrightness(null)
            panel?.setOnKeyListener(null)
            activity.savedStateRegistry.unregisterSavedStateProvider(savedDocumentKey)
            documentPicker?.unregister()
            headset?.unregister()
            webHeadset?.reject("Web stage closed")
            webHeadset = null
            headset = null
            documentPicker = null
            pendingChoice = null
            documentRevision++
            clearNetwork()
            networkView?.revoke()
            closeWebStage()
            panel = null
            headsetIO.shutdown()
            video?.let { it.close(); (it.parent as? ViewGroup)?.removeView(it) }
            video = null
        }
    }
}
