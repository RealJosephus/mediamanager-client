package dev.mediamanager.tv.playback

import org.junit.Assert.*
import org.junit.Test
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit

class PlaybackDeadlineTest {
    @Test fun timeChangesCannotExtendAnAuthorizationAcrossSleep() {
        var wall = 100000L
        var elapsed = 5000L
        var stopped = 0
        val gate = PlaybackDeadline({ wall }, { _, _ -> }, {}, { stopped++ }, { elapsed })
        gate.replace("110000")
        wall -= 60000L
        elapsed += 10000L
        gate.beforeReopen()
        assertFalse(gate.check())
        assertEquals(1, stopped)
    }

    @Test fun onlyHiddenRenewableMoviesRequireAnotherGrantOnSurfaceRecreation() {
        var stopped = 0
        val gate = PlaybackDeadline({ 100L }, { _, _ -> }, {}, { stopped++ })
        gate.replace("10000", true)
        gate.beforeReopen()
        assertTrue(gate.check())
        gate.hide()
        assertTrue(gate.check())
        gate.beforeReopen()
        gate.beforeReopen()
        assertFalse(gate.check())
        assertEquals(1, stopped)
        gate.replace("12000")
        gate.hide()
        gate.beforeReopen()
        assertTrue(gate.check())
        gate.replace("12000", true)
        gate.hide()
        gate.replace("15000", true)
        gate.beforeReopen()
        assertTrue(gate.check())
        assertEquals(1, stopped)
    }

    @Test fun surfaceResumeUsesWallTimeBeforeTheTimerRuns() {
        var now = 1000L
        val pending = mutableListOf<Pair<Runnable, Long>>()
        var stopped = 0
        val gate = PlaybackDeadline({ now }, { task, delay -> pending.add(task to delay) },
            { task -> pending.removeAll { it.first === task } }, { stopped++ })
        gate.replace("4500")
        val first = pending.single()
        assertEquals(1000L, first.second)
        // A sleeping device can wake with a Surface before Handler receives
        // a single tick. A stale Runnable can still arrive after removal.
        now = 4800L
        assertFalse(gate.check())
        assertTrue(pending.isEmpty())
        first.first.run()
        assertFalse(gate.check())
        assertEquals(1, stopped)
        gate.replace(null)
        assertTrue(gate.check())
        assertTrue(pending.isEmpty())
    }

    @Test fun replacementsKeepIndependentOwnershipAndRejectInvalidInput() {
        var now = 100L
        val pending = mutableListOf<Runnable>()
        var stopped = 0
        val gate = PlaybackDeadline({ now }, { task, _ -> pending.add(task) }, { pending.remove(it) }, { stopped++ })
        gate.replace("500")
        val stale = pending.single()
        gate.replace("500")
        val current = pending.single()
        for (invalid in listOf("", "0", "100", "-1", "100.5", "+500", "0500", "9007199254740992")) {
            assertThrows(IllegalArgumentException::class.java) { gate.replace(invalid) }
            assertSame(current, pending.single())
        }
        now = 500
        stale.run()
        assertEquals(0, stopped)
        current.run()
        assertEquals(1, stopped)
        gate.replace("750")
        val abandoned = pending.single()
        gate.clear()
        now = 900
        abandoned.run()
        assertTrue(gate.check())
        assertEquals(1, stopped)
    }

    @Test fun pausedStreamExpiresWithoutReactOrDecoderPolling() {
        val stopped = CountDownLatch(1)
        val executor = Executors.newSingleThreadScheduledExecutor()
        try {
            val gate = PlaybackDeadline(System::currentTimeMillis,
                { task, delay -> executor.schedule(task, delay, TimeUnit.MILLISECONDS) }, {}, { stopped.countDown() })
            gate.replace((System.currentTimeMillis() + 500).toString())
            assertTrue(stopped.await(5, TimeUnit.SECONDS))
            assertFalse(gate.check())
        } finally { executor.shutdownNow() }
    }
}
