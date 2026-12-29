package dev.mediamanager.tv.playback

// All calls run on the view thread. Handler delays exclude deep sleep, so
// the surface owner also checks wall time before reattaching a decoder.
internal class PlaybackDeadline(
    private val now: () -> Long,
    private val schedule: (Runnable, Long) -> Unit,
    private val cancel: (Runnable) -> Unit,
    private val expired: () -> Unit,
) {
    private var current: Alarm? = null
    private var ended = false

    private inner class Alarm(val at: Long) : Runnable {
        override fun run() {
            if (current !== this) return
            val left = at - now()
            if (left > 0) schedule(this, minOf(left, 1000L)) else revoke()
        }
    }

    fun replace(value: String?) {
        val start = now()
        val next = value?.let {
            val at = it.toLongOrNull()
            require(at != null && at.toString() == it && at in 1L..9007199254740991L && at > start) { "expired" }
            Alarm(at)
        }
        clear()
        current = next
        if (next != null) schedule(next, minOf(next.at - start, 1000L))
    }

    fun clear() {
        current?.let(cancel)
        current = null
        ended = false
    }

    private fun revoke() {
        clear()
        ended = true
        expired()
    }

    fun check(): Boolean {
        val alarm = current
        if (alarm != null && now() >= alarm.at) revoke()
        return !ended
    }
}
