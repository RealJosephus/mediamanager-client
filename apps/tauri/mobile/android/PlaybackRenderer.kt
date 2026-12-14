package dev.mediamanager.playback

import dev.mediamanager.client.R
import android.app.Activity
import android.app.AlertDialog
import android.content.Context
import android.content.ContextWrapper
import android.content.res.Configuration
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.util.Log
import android.view.ViewGroup
import android.webkit.WebView
import java.util.Locale

object PlaybackRenderer {
    private var lastRestart = -1L
    var language: String? = null

    private fun localizedResources(context: Context) = language?.let { tag ->
        val config = Configuration(context.resources.configuration)
        config.setLocale(Locale.forLanguageTag(tag))
        context.createConfigurationContext(config).resources
    } ?: context.resources

    fun localMedia(context: Context) = localizedResources(context).getString(R.string.playback_local_media)

    private fun findActivity(context: Context?): Activity? {
        var current = context
        while (current is ContextWrapper) {
            if (current is Activity) return current
            current = current.baseContext
        }
        return current as? Activity
    }

    fun recover(view: WebView): Boolean {
        val activity = findActivity(view.context) ?: return false
        (view.parent as? ViewGroup)?.removeView(view)
        view.destroy()
        if (activity.isFinishing || activity.isDestroyed) return true
        val now = SystemClock.elapsedRealtime()
        val last = lastRestart
        Log.w("MMPlayback", "Replacing the closed WebView renderer")
        Handler(Looper.getMainLooper()).post {
            if (activity.isFinishing || activity.isDestroyed) return@post
            fun reopen() {
                lastRestart = SystemClock.elapsedRealtime()
                activity.recreate()
            }
            if (last < 0 || now - last !in 0L..15_000L) reopen()
            else {
                val resources = localizedResources(activity)
                val dialog = AlertDialog.Builder(activity)
                    .setMessage(resources.getString(R.string.playback_controls_closed))
                    .setPositiveButton(resources.getString(R.string.playback_reopen)) { _, _ -> reopen() }
                    .setNegativeButton(resources.getString(R.string.playback_close)) { _, _ -> activity.finish() }
                    .setCancelable(false)
                    .create()
                dialog.window?.decorView?.layoutDirection = resources.configuration.layoutDirection
                dialog.show()
            }
        }
        return true
    }
}
