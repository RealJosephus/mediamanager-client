package dev.mediamanager.playback

import dev.mediamanager.client.R
import android.app.Activity
import android.app.AlertDialog
import android.content.Context
import android.content.ContextWrapper
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.util.Log
import android.view.ViewGroup
import android.webkit.WebView

object PlaybackRenderer {
    private var lastRestart = -1L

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
            else AlertDialog.Builder(activity)
                .setMessage(R.string.playback_controls_closed)
                .setPositiveButton(R.string.playback_reopen) { _, _ -> reopen() }
                .setNegativeButton(R.string.playback_close) { _, _ -> activity.finish() }
                .setCancelable(false)
                .show()
        }
        return true
    }
}
