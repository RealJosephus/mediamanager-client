package dev.mediamanager.playback

import android.app.Activity
import android.content.Intent
import android.graphics.Color
import android.os.Build
import android.view.View
import android.view.ViewGroup
import android.view.WindowInsets
import android.view.WindowInsetsController
import android.webkit.WebView
import androidx.activity.result.ActivityResult
import androidx.appcompat.app.AppCompatActivity
import app.tauri.annotation.ActivityCallback
import app.tauri.annotation.Command
import app.tauri.annotation.TauriPlugin
import app.tauri.plugin.Invoke
import app.tauri.plugin.JSObject
import app.tauri.plugin.Plugin

@TauriPlugin
class PlaybackPlugin(private val host: Activity) : Plugin(host) {
    private var video: PlaybackSurface? = null
    private var picking = false

    override fun load(webView: WebView) {
        webView.setBackgroundColor(Color.TRANSPARENT)
        webView.post {
            val parent = webView.parent as? ViewGroup ?: return@post
            if (host.isDestroyed || video != null) return@post
            parent.setBackgroundColor(Color.BLACK)
            val surface = PlaybackSurface(host, Build.HARDWARE in setOf("ranchu", "goldfish", "cuttlefish"))
            parent.addView(surface, parent.indexOfChild(webView), ViewGroup.LayoutParams(-1, -1))
            video = surface
        }
    }

    private fun withVideo(invoke: Invoke, action: (PlaybackSurface) -> JSObject?) {
        host.runOnUiThread {
            try {
                val surface = video ?: throw IllegalStateException("The Android video surface is unavailable")
                invoke.resolve(action(surface))
            } catch (error: Exception) {
                invoke.reject(error.message ?: error.toString())
            }
        }
    }

    @Command
    fun chooseFile(invoke: Invoke) {
        host.runOnUiThread {
            if (picking) { invoke.reject("A document picker is already open"); return@runOnUiThread }
            val intent = Intent(Intent.ACTION_OPEN_DOCUMENT).apply {
                addCategory(Intent.CATEGORY_OPENABLE)
                type = "*/*"
                addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
            }
            try {
                picking = true
                startActivityForResult(invoke, intent, "documentSelected")
            } catch (error: Exception) {
                picking = false
                invoke.reject(error.message ?: error.toString())
            }
        }
    }

    @ActivityCallback
    fun documentSelected(invoke: Invoke, result: ActivityResult) {
        picking = false
        if (result.resultCode != Activity.RESULT_OK) { invoke.resolve(); return }
        val uri = result.data?.data
        withVideo(invoke) { it.openDocument(uri); null }
    }

    @Command fun status(invoke: Invoke) = withVideo(invoke) { JSObject(it.status().toString()) }
    @Command fun statistics(invoke: Invoke) = withVideo(invoke) { JSObject(it.statistics()) }
    @Command fun seek(invoke: Invoke) = withVideo(invoke) { it.seek(invoke.getArgs().getDouble("seconds")); null }
    @Command fun setPaused(invoke: Invoke) = withVideo(invoke) { it.setPaused(invoke.getArgs().getBoolean("paused")); null }
    @Command fun stop(invoke: Invoke) = withVideo(invoke) { it.stop(); null }

    @Suppress("DEPRECATION")
    @Command fun fullscreen(invoke: Invoke) = withVideo(invoke) {
        val enabled = invoke.getArgs().getBoolean("enabled")
        if (Build.VERSION.SDK_INT >= 30) {
            host.window.insetsController?.let { controller ->
                controller.systemBarsBehavior = WindowInsetsController.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE
                if (enabled) controller.hide(WindowInsets.Type.systemBars()) else controller.show(WindowInsets.Type.systemBars())
            }
        } else {
            host.window.decorView.systemUiVisibility = if (enabled) View.SYSTEM_UI_FLAG_FULLSCREEN or
                View.SYSTEM_UI_FLAG_HIDE_NAVIGATION or View.SYSTEM_UI_FLAG_IMMERSIVE_STICKY else View.SYSTEM_UI_FLAG_VISIBLE
        }
        null
    }

    override fun onDestroy(activity: AppCompatActivity) {
        if (activity === host) {
            video?.let { it.close(); (it.parent as? ViewGroup)?.removeView(it) }
            video = null
        }
    }
}
