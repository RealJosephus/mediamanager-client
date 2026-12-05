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
import androidx.activity.result.ActivityResultLauncher
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.app.AppCompatActivity
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat
import app.tauri.annotation.Command
import app.tauri.annotation.TauriPlugin
import app.tauri.plugin.Invoke
import app.tauri.plugin.JSObject
import app.tauri.plugin.Plugin

@TauriPlugin
class PlaybackPlugin(private val host: Activity) : Plugin(host) {
    private var video: PlaybackSurface? = null
    private var documentPicker: ActivityResultLauncher<Intent>? = null
    private var pendingChoice: Invoke? = null
    private var selectionError: String? = null

    override fun load(webView: WebView) {
        webView.setBackgroundColor(Color.TRANSPARENT)
        webView.post {
            val parent = webView.parent as? ViewGroup ?: return@post
            if (host.isDestroyed || video != null) return@post
            parent.setBackgroundColor(Color.BLACK)
            val surface = PlaybackSurface(host, Build.HARDWARE in setOf("ranchu", "goldfish", "cuttlefish"))
            parent.addView(surface, parent.indexOfChild(webView), ViewGroup.LayoutParams(-1, -1))
            video = surface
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
                    }
                    request?.resolve()
                } catch (error: Exception) {
                    val message = error.message ?: error.toString()
                    selectionError = message
                    request?.reject(message)
                }
            }
            // Android 15 lays the video underneath the system bars. Keep the interactive WebView inside them.
            ViewCompat.setOnApplyWindowInsetsListener(webView) { view, insets ->
                val bars = insets.getInsets(WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout())
                val origin = IntArray(2)
                parent.getLocationInWindow(origin)
                val root = parent.rootView
                val left = (bars.left - origin[0]).coerceAtLeast(0)
                val top = (bars.top - origin[1]).coerceAtLeast(0)
                val right = (bars.right - (root.width - origin[0] - parent.width)).coerceAtLeast(0)
                val bottom = (bars.bottom - (root.height - origin[1] - parent.height)).coerceAtLeast(0)
                val layout = view.layoutParams as? ViewGroup.MarginLayoutParams
                if (layout != null && (layout.leftMargin != left || layout.topMargin != top ||
                        layout.rightMargin != right || layout.bottomMargin != bottom)) {
                    layout.setMargins(left, top, right, bottom)
                    view.layoutParams = layout
                }
                insets
            }
            ViewCompat.requestApplyInsets(webView)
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
            if (pendingChoice != null) { invoke.reject("A document picker is already open"); return@runOnUiThread }
            val intent = Intent(Intent.ACTION_OPEN_DOCUMENT).apply {
                addCategory(Intent.CATEGORY_OPENABLE)
                type = "*/*"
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

    @Command fun status(invoke: Invoke) = withVideo(invoke) {
        selectionError?.let { message -> throw IllegalStateException(message) }
        JSObject(it.status().toString())
    }
    @Command fun statistics(invoke: Invoke) = withVideo(invoke) { JSObject(it.statistics()) }
    @Command fun seek(invoke: Invoke) = withVideo(invoke) { it.seek(invoke.getArgs().getDouble("seconds")); null }
    @Command fun setPaused(invoke: Invoke) = withVideo(invoke) { it.setPaused(invoke.getArgs().getBoolean("paused")); null }
    @Command fun stop(invoke: Invoke) = withVideo(invoke) { selectionError = null; it.stop(); null }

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
            documentPicker?.unregister()
            documentPicker = null
            pendingChoice = null
            video?.let { it.close(); (it.parent as? ViewGroup)?.removeView(it) }
            video = null
        }
    }
}
