package dev.mediamanager.tv.playback

import android.content.Context
import android.icu.util.ULocale
import android.net.Uri
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.system.ErrnoException
import android.system.Os
import android.system.OsConstants
import android.widget.FrameLayout
import dev.mediamanager.playback.PlaybackSurface
import expo.modules.kotlin.AppContext
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import expo.modules.kotlin.viewevent.EventDispatcher
import expo.modules.kotlin.views.ExpoView
import java.io.File

private fun offlineDirectory(context: Context) = File(context.filesDir.canonicalFile, "mediamanager-offline")

private fun offlineFileSize(context: Context, slot: String, id: String, limit: Long): Long {
    require(slot.matches(Regex("[A-Za-z0-9_-]{1,128}")) && id.matches(Regex("[a-f0-9]{32}")))
    require(limit in 0..9007199254740991L)
    val file = File(offlineDirectory(context), "s-$slot/$id.media")
    require(file.canonicalFile == file)
    val mode = if (limit == 0L) OsConstants.O_RDONLY else OsConstants.O_RDWR
    val descriptor = try {
        Os.open(file.path, mode or OsConstants.O_NOFOLLOW or OsConstants.O_NONBLOCK, 0)
    } catch (error: ErrnoException) {
        if (error.errno == OsConstants.ENOENT) return -1L
        throw error
    }
    try {
        val info = Os.fstat(descriptor)
        require(OsConstants.S_ISREG(info.st_mode) && info.st_nlink == 1L)
        if (limit == 0L || info.st_size <= limit) return info.st_size
        Os.ftruncate(descriptor, limit)
        return Os.fstat(descriptor).st_size
    } finally {
        Os.close(descriptor)
    }
}

class TVPlaybackView(context: Context, appContext: AppContext) : ExpoView(context, appContext) {
    private val onSurfaceAttached by EventDispatcher()
    private val surface = PlaybackSurface(context, Build.HARDWARE in setOf("ranchu", "goldfish", "cuttlefish"))
    private val handler = Handler(Looper.getMainLooper())
    private var released: String? = null
    private val deadline = PlaybackDeadline(System::currentTimeMillis, { task, delay -> handler.postDelayed(task, delay) },
        { handler.removeCallbacks(it) }, ::expireNetwork, SystemClock::elapsedRealtime)
    val playback: PlaybackSurface
        get() {
            check(deadline.check()) { "expired" }
            return surface
        }
    private var current: String? = null
    private var openError: String? = null
    private var playbackError: String? = null

    init {
        surface.setBeforeSurfaceResume { deadline.beforeReopen() }
        addView(surface, FrameLayout.LayoutParams(-1, -1))
    }

    override fun onWindowVisibilityChanged(visibility: Int) {
        if (visibility != VISIBLE && current != null) deadline.hide()
        super.onWindowVisibilityChanged(visibility)
    }

    private fun expireNetwork() {
        val clock = runCatching { surface.finalClock() }.getOrNull()
            ?: org.json.JSONObject().put("time", 0).put("duration", 0).put("paused", true).put("ended", false)
        released = clock.put("error", "expired").put("subtitleRows", 0).toString()
        current = null
        setAwake(false)
        surface.stop()
    }

    override fun onAttachedToWindow() {
        super.onAttachedToWindow()
        onSurfaceAttached(emptyMap())
    }

    private fun setAwake(active: Boolean) {
        post { if (keepScreenOn != active) keepScreenOn = active }
    }

    fun open(value: String?) {
        if (value == current && openError == null) return
        deadline.clear()
        released = null
        current = null
        openError = null
        playbackError = null
        setAwake(false)
        playback.stop()
        if (value == null) return
        try {
            val uri = Uri.parse(value)
            require(uri.scheme == "file") { "Select a cached video" }
            val file = File(requireNotNull(uri.path)).canonicalFile
            val cache = context.cacheDir.canonicalFile
            val parent = requireNotNull(file.parentFile)
            val offline = parent.parentFile == offlineDirectory(context) &&
                parent.name.matches(Regex("s-[A-Za-z0-9_-]{1,128}")) && file.name.matches(Regex("[a-f0-9]{32}[.]media"))
            require((parent == File(cache, "mediamanager-videos") || offline) && file.isFile) { "The cached video is unavailable" }
            playback.open(file.path)
            current = value
        } catch (error: Exception) {
            playback.stop()
            openError = error.message ?: "Cannot open the cached video"
        }
    }

    fun state(includeStatistics: Boolean): String {
        if (!deadline.check()) return checkNotNull(released)
        val state = try {
            surface.status()
        } catch (error: Exception) {
            setAwake(false)
            playbackError = error.message ?: "Cannot read playback state"
            if (playbackError?.startsWith("media-") == true) {
                return org.json.JSONObject().put("time", 0).put("duration", 0).put("paused", true)
                    .put("ended", false).put("subtitleRows", 0).put("error", playbackError).toString()
            }
            throw error
        }
        if (includeStatistics) {
            try {
                state.put("statistics", org.json.JSONObject(playback.statistics()))
            } catch (error: Exception) {
                playbackError = error.message ?: "Cannot read playback statistics"
                throw error
            }
        }
        val activeError = openError ?: state.optString("error").takeIf { it.isNotEmpty() } ?: playbackError
        if (activeError != null) {
            playbackError = activeError
            state.put("error", activeError)
        }
        val playing = activeError == null && !state.optBoolean("paused", true) && !state.optBoolean("ended", false)
        setAwake(playing)
        return state.toString()
    }

    fun openNetwork(url: String, title: String, position: Double, paused: Boolean, protectedContent: Boolean, options: Map<String, String>) {
        val uri = Uri.parse(url)
        require(uri.scheme in setOf("http", "https") && !uri.host.isNullOrEmpty() && uri.userInfo == null && uri.fragment == null) {
            "Invalid network video address"
        }
        require(position.isFinite() && position >= 0.0) { "Invalid playback position" }
        deadline.replace(options["expiresAtMs"], options["reauthorize"] == "true")
        if (windowVisibility != VISIBLE) deadline.hide()
        released = null
        surface.stop()
        current = null
        openError = null
        playbackError = null
        setAwake(false)
        playback.openNetwork(url, title, position, paused, protectedContent, options["referrer"].orEmpty(),
            options["sourcePluginId"].orEmpty(), options["localRecovery"].orEmpty())
        current = url
    }

    fun setPaused(value: Boolean?, revision: Long? = null) {
        val state = playback.status()
        if (revision != null) {
            check(revision > 0 && state.optLong("trackRevision") == revision) { "Playback changed" }
        }
        playbackError = null
        val ended = state.getBoolean("ended")
        val pause = value ?: (!ended && !state.getBoolean("paused"))
        if (ended && !pause) {
            if (revision == null) playback.seek(0.0)
            else check(playback.seekTrack(revision, 0.0)) { "Playback changed" }
        }
        playback.setPaused(pause)
        setAwake(!pause)
    }

    fun seek(seconds: Double) {
        playbackError = null
        playback.seek(seconds)
    }

    fun seekTrack(revision: Long, seconds: Double): Boolean {
        if (!playback.seekTrack(revision, seconds)) return false
        playbackError = null
        return true
    }

    fun setVideoOutputMode(mode: String) {
        playbackError = null
        playback.setVideoOutputMode(mode)
    }

    fun closePlayback() {
        deadline.clear()
        released = null
        setAwake(false)
        surface.close()
    }
}

class TVPlaybackModule : Module() {
    override fun definition() = ModuleDefinition {
        Name("TVPlayback")
        AsyncFunction("offlineFileSize") { slot: String, id: String, limit: Long ->
            offlineFileSize(requireNotNull(appContext.reactContext), slot, id, limit)
        }
        Function("qualityNetwork") {
            appContext.reactContext?.let { PlaybackSurface.qualityNetwork(it) } ?: "unknown"
        }
        Function("displayLanguage") { tag: String, locale: String ->
            val language = ULocale.createCanonical(ULocale.forLanguageTag(tag).name)
            if (language.language.isEmpty()) null else language.getDisplayName(ULocale.forLanguageTag(locale))
        }
        Function("thirdPartyNotices") {
            val assets = appContext.reactContext?.assets ?: return@Function ""
            val parts = mutableListOf<String>()
            runCatching { assets.open("MediaManager-Licenses.txt").bufferedReader().use { it.readText() } }
                .getOrNull()?.takeIf { it.isNotBlank() }?.let(parts::add)
            runCatching { assets.list("PlaybackLicenses")?.sorted().orEmpty() }.getOrDefault(emptyList())
                .filter { it.endsWith(".txt", ignoreCase = true) }
                .forEach { name ->
                    runCatching { assets.open("PlaybackLicenses/$name").bufferedReader().use { it.readText() } }
                        .getOrNull()?.takeIf { it.isNotBlank() }?.let { parts.add("$name\n$it") }
                }
            parts.joinToString("\n\n")
        }
        View(TVPlaybackView::class) {
            Events("onSurfaceAttached")
            Prop("source") { view: TVPlaybackView, uri: String? -> view.open(uri) }
            AsyncFunction("openNetwork") { view: TVPlaybackView, url: String, title: String, position: Double, paused: Boolean, protectedContent: Boolean, options: Map<String, String> ->
                view.openNetwork(url, title, position, paused, protectedContent, options)
            }
            AsyncFunction("updateForegroundMask") { view: TVPlaybackView, revision: Long, update: String ->
                view.playback.updateForegroundMask(revision, update)
            }
            AsyncFunction("playbackFilter") { view: TVPlaybackView, revision: Long, request: String ->
                view.playback.playbackFilter(revision, request)
            }
            AsyncFunction("timelinePreview") { view: TVPlaybackView, revision: Long, request: String ->
                view.playback.timelinePreview(revision, request)
            }
            AsyncFunction("setVideoShaders") { view: TVPlaybackView, revision: Long, selection: String ->
                view.playback.setVideoShaders(revision, selection)
            }
            AsyncFunction("playbackState") { view: TVPlaybackView, includeStatistics: Boolean -> view.state(includeStatistics) }
            AsyncFunction("setPaused") { view: TVPlaybackView, paused: Boolean? -> view.setPaused(paused) }
            AsyncFunction("setTrackPaused") { view: TVPlaybackView, revision: Long, paused: Boolean? ->
                view.setPaused(paused, revision)
            }
            AsyncFunction("seek") { view: TVPlaybackView, seconds: Double -> view.seek(seconds) }
            AsyncFunction("seekTrack") { view: TVPlaybackView, revision: Long, seconds: Double -> view.seekTrack(revision, seconds) }
            AsyncFunction("playbackTracks") { view: TVPlaybackView -> view.playback.tracks() }
            AsyncFunction("selectRendition") { view: TVPlaybackView, revision: Long, id: Int ->
                view.playback.selectRendition(revision, id)
            }
            AsyncFunction("selectPlaybackTrack") { view: TVPlaybackView, revision: Long, subtitle: Boolean, id: Int ->
                view.playback.selectTrack(revision, subtitle, id)
            }
            AsyncFunction("selectLibraryVideo") { view: TVPlaybackView, revision: Long, url: String ->
                view.playback.selectLibraryVideo(revision, url)
            }

            AsyncFunction("queueMusic") { view: TVPlaybackView, revision: Long, url: String, gainDb: Double, sourcePluginId: String ->
                view.playback.queueMusic(revision, url, gainDb, sourcePluginId)
            }
            AsyncFunction("loadLibraryAudio") { view: TVPlaybackView, revision: Long, url: String ->
                view.playback.loadLibraryAudio(revision, url)
            }
            AsyncFunction("playbackLevel") { view: TVPlaybackView, revision: Long, key: String, value: Double ->
                view.playback.setPlaybackLevel(revision, key, value)
            }
            AsyncFunction("trackDelay") { view: TVPlaybackView, revision: Long, subtitle: Boolean, milliseconds: Double ->
                view.playback.setTrackDelay(revision, subtitle, milliseconds)
            }
            AsyncFunction("subtitleControl") { view: TVPlaybackView, revision: Long, request: String ->
                view.playback.subtitleControl(revision, request)
            }
            AsyncFunction("loadRemoteSubtitle") { view: TVPlaybackView, revision: Long, source: String, title: String, language: String ->
                view.playback.loadRemoteSubtitle(revision, source, title, language)
            }
            AsyncFunction("setVideoOutputMode") { view: TVPlaybackView, mode: String -> view.setVideoOutputMode(mode) }
            OnViewDestroys { view: TVPlaybackView -> view.closePlayback() }
        }
    }
}
