package dev.mediamanager.tv.playback

import android.content.Context
import android.icu.util.ULocale
import android.net.Uri
import android.os.Build
import android.widget.FrameLayout
import dev.mediamanager.playback.PlaybackSurface
import expo.modules.kotlin.AppContext
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import expo.modules.kotlin.views.ExpoView
import java.io.File

class TVPlaybackView(context: Context, appContext: AppContext) : ExpoView(context, appContext) {
    val playback = PlaybackSurface(context, Build.HARDWARE in setOf("ranchu", "goldfish", "cuttlefish"))
    private var current: String? = null
    private var openError: String? = null

    init {
        addView(playback, FrameLayout.LayoutParams(-1, -1))
    }

    fun open(value: String?) {
        if (value == current && openError == null) return
        current = null
        openError = null
        playback.stop()
        if (value == null) return
        try {
            val uri = Uri.parse(value)
            require(uri.scheme == "file") { "Select a cached video" }
            val file = File(requireNotNull(uri.path)).canonicalFile
            val directory = File(context.cacheDir, "mediamanager-videos").canonicalFile
            require(file.parentFile == directory && file.isFile) { "The cached video is unavailable" }
            playback.open(file.path)
            current = value
        } catch (error: Exception) {
            playback.stop()
            openError = error.message ?: "Cannot open the cached video"
        }
    }

    fun state(includeStatistics: Boolean): String {
        val state = playback.status()
        if (includeStatistics) state.put("statistics", org.json.JSONObject(playback.statistics()))
        openError?.let { state.put("error", it) }
        return state.toString()
    }

    fun setPaused(value: Boolean?) {
        val state = playback.status()
        val ended = state.getBoolean("ended")
        val pause = value ?: (!ended && !state.getBoolean("paused"))
        if (ended && !pause) playback.seek(0.0)
        playback.setPaused(pause)
    }
}

class TVPlaybackModule : Module() {
    override fun definition() = ModuleDefinition {
        Name("TVPlayback")
        Function("displayLanguage") { tag: String, locale: String ->
            val language = ULocale.createCanonical(ULocale.forLanguageTag(tag).name)
            if (language.language.isEmpty()) null else language.getDisplayName(ULocale.forLanguageTag(locale))
        }
        View(TVPlaybackView::class) {
            Prop("source") { view: TVPlaybackView, uri: String? -> view.open(uri) }
            AsyncFunction("playbackState") { view: TVPlaybackView, includeStatistics: Boolean -> view.state(includeStatistics) }
            AsyncFunction("setPaused") { view: TVPlaybackView, paused: Boolean? -> view.setPaused(paused) }
            AsyncFunction("seek") { view: TVPlaybackView, seconds: Double -> view.playback.seek(seconds) }
            AsyncFunction("playbackTracks") { view: TVPlaybackView -> view.playback.tracks() }
            AsyncFunction("selectPlaybackTrack") { view: TVPlaybackView, revision: Long, subtitle: Boolean, id: Int ->
                view.playback.selectTrack(revision, subtitle, id)
            }
            AsyncFunction("setVideoOutputMode") { view: TVPlaybackView, mode: String -> view.playback.setVideoOutputMode(mode) }
            OnViewDestroys { view: TVPlaybackView -> view.playback.close() }
        }
    }
}
