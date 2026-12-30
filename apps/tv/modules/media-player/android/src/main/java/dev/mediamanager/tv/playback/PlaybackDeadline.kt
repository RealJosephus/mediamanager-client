package dev.mediamanager.tv.playback

// All calls run on the view thread. Handler delays exclude deep sleep, so
// the surface owner also checks wall time before reattaching a decoder.
internal class PlaybackDeadline(
    private val now: () -> Long,
    private val schedule: (Runnable, Long) -> Unit,
    private val cancel: (Runnable) -> Unit,
    private val expired: () -> Unit,
    private val elapsed: () -> Long = now,
) {
    private var current: Alarm? = null
    private var ended = false
    private var recheck = false
    private var hidden = false

    private inner class Alarm(val at: Long, val duration: Long) : Runnable {
        private val started = elapsed()
        fun remaining() = minOf(at - now(), duration - (elapsed() - started))
        override fun run() {
            if (current !== this) return
            val left = remaining()
            if (left > 0) schedule(this, minOf(left, 1000L)) else revoke()
        }
    }

    fun replace(value: String?, reauthorize: Boolean = false) {
        val start = now()
        val next = value?.let {
            val at = it.toLongOrNull()
            require(at != null && at.toString() == it && at in 1L..9007199254740991L && at > start) { "expired" }
            Alarm(at, at - start)
        }
        clear()
        current = next
        recheck = next != null && reauthorize
        if (next != null) schedule(next, minOf(next.at - start, 1000L))
    }

    fun clear() {
        current?.let(cancel)
        current = null
        ended = false
        recheck = false
        hidden = false
    }

    private fun revoke() {
        clear()
        ended = true
        expired()
    }

    fun check(): Boolean {
        val alarm = current
        if (alarm != null && alarm.remaining() <= 0) revoke()
        return !ended
    }

    fun hide() {
        hidden = recheck
    }

    // Surface creation can beat both React's foreground event and the
    // issuer's wall clock. A recoverable signed movie needs a fresh grant
    // before mpv can open a second connection after leaving the app.
    fun beforeReopen() {
        if (hidden) revoke() else check()
    }
}
