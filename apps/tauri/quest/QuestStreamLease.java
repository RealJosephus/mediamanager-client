package dev.mediamanager.playback;

import android.content.Intent;
import android.os.Binder;
import android.os.Bundle;
import android.os.IBinder;
import android.os.Parcel;
import android.os.Process;
import android.os.RemoteException;
import android.view.Surface;
import java.util.UUID;

/** One flat-to-OpenXR handoff, claimed through a private bound service. */
final class QuestStreamLease extends Binder implements IBinder.DeathRecipient {
    static final int RETURNED = 0, VIEW_FAILED = 1, STREAM_FAILED = 2;
    // The release parcel carries a status and numeric controls. Never relay decoder messages,
    // HTTP reason phrases, signed URLs or headers to the library process.
    private static final int FIRST_FAILURE = 3;
    private static final String[] FAILURES = {
        "media-open", "media-format", "media-decoder", "media-audio-output", "media-video-output",
        "media-memory", "media-decoder-load", "expired", "forbidden", "unauthorized", "configuration-changed", "playback-limit"
    };

    static int streamFailure(Throwable error) {
        String message = error.getMessage();
        for (int i = 0; i < FAILURES.length; i++) {
            if (FAILURES[i].equals(message)) return FIRST_FAILURE + i;
        }
        return message != null && message.matches("media-http-[45][0-9]{2}")
            ? Integer.parseInt(message.substring("media-http-".length())) : STREAM_FAILED;
    }

    static String networkError(int outcome) {
        if (outcome == RETURNED || outcome == VIEW_FAILED) return null;
        if (outcome >= FIRST_FAILURE && outcome < FIRST_FAILURE + FAILURES.length) return FAILURES[outcome - FIRST_FAILURE];
        if (outcome >= 400 && outcome <= 599) return "media-http-" + outcome;
        // Binder death and unknown errors are not evidence of a bad address.
        return "native-playback-unavailable";
    }

    static final String EXTRA = "dev.mediamanager.playback.streamLease";
    private static final int OPEN = FIRST_CALL_TRANSACTION, CLOCK = OPEN + 1, RELEASE = OPEN + 2, CANCEL = OPEN + 3;
    private static final int SCREEN = CANCEL + 1;
    static final int ATTACH = 1, READ = 2, PLAY = 3, PAUSE = 4, SEEK = 5, DETACH = 6;
    private Bundle source;
    private String pendingKey;
    private IBinder decoder;
    private boolean revoked, released;
    private long expiresAtMs, renewedUntil;
    private final boolean withSidecar;
    private final boolean withSecondary;
    private SubtitleState subtitles;
    private Bundle renewal;
    private Listener listener;
    private Clock clock;

    static final class Clock {
        final double time, duration;
        final boolean paused, ended;
        final int subtitleRows;
        Clock(double time, double duration, boolean paused, boolean ended) {
            this(time, duration, paused, ended, 0);
        }
        Clock(double time, double duration, boolean paused, boolean ended, int subtitleRows) {
            this.time = time;
            this.duration = duration;
            this.paused = paused;
            this.ended = ended;
            this.subtitleRows = !ended && subtitleRows >= 0 && subtitleRows < (1 << 30) ? subtitleRows : 0;
        }
    }

    interface Listener {
        void sampled(QuestStreamLease lease);
        void finished(QuestStreamLease lease, int outcome);
    }

    interface Viewport extends Listener {
        Bundle update(int operation, Surface surface, double seconds);
    }

    QuestStreamLease(Bundle source, long expiresAtMs, Clock clock, Listener listener) {
        this.source = source;
        this.withSidecar = source.containsKey("subtitleSource");
        this.withSecondary = source.containsKey("secondarySubtitleSource");
        this.expiresAtMs = expiresAtMs;
        this.clock = clock;
        this.listener = listener;
    }

    synchronized Clock clock() { return clock; }
    synchronized long decoderDeadline() { return expiresAtMs; }
    synchronized SubtitleState subtitles() { return subtitles; }
    synchronized boolean claimed() { return decoder != null; }
    private boolean valid() { return !released && !revoked && System.currentTimeMillis() < expiresAtMs; }

    // Keep the original deadline until the bound decoder actually collects the
    // replacement. An unclaimed, expired or superseded grant cannot be revived.
    synchronized boolean renew(long previous, long until, String url, String subtitle) {
        return renew(previous, until, url, subtitle, null);
    }

    synchronized boolean renew(long previous, long until, String url, String subtitle, String secondary) {
        if (!valid() || clock.ended || decoder == null || listener instanceof Viewport || renewal != null ||
                previous != expiresAtMs || until <= previous || url == null || url.isEmpty() ||
                (withSidecar && (subtitle == null || subtitle.isEmpty())) ||
                (withSecondary && (secondary == null || secondary.isEmpty()))) return false;
        renewal = new Bundle();
        renewal.putString("url", url);
        if (withSidecar) renewal.putString("subtitleSource", subtitle);
        if (withSecondary) renewal.putString("secondarySubtitleSource", secondary);
        renewedUntil = until;
        return true;
    }

    synchronized void attachTo(Intent request) {
        if (!valid() || pendingKey != null || decoder != null) throw new IllegalStateException("Invalid movie handoff");
        pendingKey = UUID.randomUUID().toString();
        QuestStreamService.offer(pendingKey, this);
        request.putExtra(EXTRA, pendingKey);
    }

    // Atomically withdraw only a pending handoff. A decoder which won the
    // race with the UI timeout already owns the session and its clock.
    synchronized void failUnclaimedView() {
        if (!released && !revoked && decoder == null) finish(VIEW_FAILED);
    }

    synchronized void revoke() {
        if (released || revoked) return;
        revoked = true;
        source = null;
        renewal = null;
        if (decoder == null) { finish(RETURNED); return; }
        Parcel data = Parcel.obtain();
        try { decoder.transact(CANCEL, data, null, IBinder.FLAG_ONEWAY); }
        catch (RemoteException dead) { finish(STREAM_FAILED); }
        finally { data.recycle(); }
    }

    @Override public synchronized void binderDied() { finish(STREAM_FAILED); }

    private void finish(int outcome) {
        if (released) return;
        released = true;
        if (pendingKey != null) QuestStreamService.withdraw(pendingKey, this);
        source = null;
        renewal = null;
        if (decoder != null) decoder.unlinkToDeath(this, 0);
        decoder = null;
        Listener owner = listener;
        listener = null;
        owner.finished(this, outcome);
    }

    @Override protected boolean onTransact(int code, Parcel data, Parcel reply, int flags) throws RemoteException {
        if (code != SCREEN) return transfer(code, data, reply, flags);
        if (getCallingUid() != Process.myUid()) throw new SecurityException("Private playback session");
        IBinder peer = data.readStrongBinder();
        int op = data.readInt();
        double seconds = data.readDouble();
        Viewport target;
        synchronized (this) {
            if (!valid() || decoder == null || !decoder.equals(peer) || !(listener instanceof Viewport) ||
                    op < ATTACH || op > DETACH || !Double.isFinite(seconds)) {
                reply.writeBundle(null);
                return true;
            }
            target = (Viewport)listener;
        }
        // Moving the producer to a display may need the UI thread, which can
        // independently revoke this lease. Never call it while holding our lock.
        Surface surface = op == ATTACH ? Surface.CREATOR.createFromParcel(data) : null;
        reply.writeBundle(target.update(op, surface, seconds));
        return true;
    }

    private synchronized boolean transfer(int code, Parcel data, Parcel reply, int flags) throws RemoteException {
        if (code != OPEN && code != CLOCK && code != RELEASE) return super.onTransact(code, data, reply, flags);
        if (getCallingUid() != Process.myUid()) throw new SecurityException("Private playback session");
        IBinder peer = data.readStrongBinder();
        if (code == OPEN) {
            if (!valid() || decoder != null || peer == null) { reply.writeBundle(null); return true; }
            peer.linkToDeath(this, 0);
            decoder = peer;
            reply.writeBundle(source);
            source = null;
        } else {
            if (peer == null || !peer.equals(decoder)) { reply.writeInt(0); return true; }
            if (code == CLOCK && (!valid() || clock.ended)) { reply.writeInt(0); return true; }
            double time = data.readDouble(), duration = data.readDouble();
            boolean paused = data.readInt() != 0, ended = data.readInt() != 0;
            // Only CLOCK can carry this trailing field. RELEASE retains its outcome and optional bundle.
            int rows = code == CLOCK && data.dataAvail() >= 4 ? data.readInt() : 0;
            // RELEASE can report the last seek after cancellation. Once the
            // decoder signalled EOF, teardown may already have reset its time.
            if (!clock.ended) clock = new Clock(Double.isFinite(time) && time >= 0 ? time : clock.time,
                Double.isFinite(duration) && duration > 0 ? duration : clock.duration, paused, ended, rows);
            if (code == RELEASE) {
                int outcome = data.readInt();
                if (outcome == RETURNED && valid() && data.dataAvail() > 0) subtitles = SubtitleState.from(data.readBundle());
                finish(outcome);
            }
            else if (valid()) listener.sampled(this);
            if (valid() && renewal != null && !ended) {
                reply.writeInt(2);
                reply.writeBundle(renewal);
                expiresAtMs = renewedUntil;
                renewal = null;
            } else reply.writeInt(valid() ? 1 : 0);
        }
        return true;
    }

    /** Held by the decoder until after its surfaces and libmpv have been released. */
    static final class Client extends Binder implements IBinder.DeathRecipient {
        private final IBinder owner;
        private Bundle renewal;
        private volatile boolean closed;
        private final Runnable cancel;
        Client(IBinder owner, Runnable cancel) { this.owner = owner; this.cancel = cancel; }

        private synchronized boolean close() {
            if (closed) return false;
            closed = true;
            renewal = null;
            return true;
        }

        @Override public void binderDied() { if (close()) cancel.run(); }

        @Override protected boolean onTransact(int code, Parcel data, Parcel reply, int flags) throws RemoteException {
            if (code != CANCEL) return super.onTransact(code, data, reply, flags);
            if (getCallingUid() != Process.myUid()) throw new SecurityException("Private playback session");
            if (close()) cancel.run();
            return true;
        }

        Bundle open() throws RemoteException {
            if (closed) return null;
            Parcel data = Parcel.obtain(), reply = Parcel.obtain();
            try {
                data.writeStrongBinder(this);
                if (!owner.transact(OPEN, data, reply, 0)) throw new RemoteException();
                Bundle stream = reply.readBundle();
                if (stream != null) owner.linkToDeath(this, 0);
                return stream;
            } finally { data.recycle(); reply.recycle(); }
        }

        boolean sample(double time, double duration, boolean paused, boolean ended) throws RemoteException {
            return sample(time, duration, paused, ended, 0);
        }

        boolean sample(double time, double duration, boolean paused, boolean ended, int subtitleRows) throws RemoteException {
            return report(CLOCK, time, duration, paused, ended, RETURNED, null, subtitleRows);
        }

        synchronized boolean updateSource(Bundle stream) {
            if (closed || renewal == null) return false;
            stream.putAll(renewal);
            renewal = null;
            return true;
        }

        Bundle screen(int op, Surface surface, double seconds) throws RemoteException {
            Parcel data = Parcel.obtain(), reply = Parcel.obtain();
            try {
                data.writeStrongBinder(this);
                data.writeInt(op);
                data.writeDouble(seconds);
                if (op == ATTACH) surface.writeToParcel(data, 0);
                if (!owner.transact(SCREEN, data, reply, 0)) throw new RemoteException();
                return reply.readBundle();
            } finally { data.recycle(); reply.recycle(); }
        }

        void finish(double time, double duration, boolean paused, boolean ended, int outcome) throws RemoteException {
            report(RELEASE, time, duration, paused, ended, outcome, null, 0);
        }

        void finishMovie(double time, double duration, boolean paused, boolean ended, int outcome, Bundle subtitles) throws RemoteException {
            report(RELEASE, time, duration, paused, ended, outcome, subtitles, 0);
        }

        private boolean report(int code, double time, double duration, boolean paused, boolean ended, int outcome, Bundle subtitles, int subtitleRows) throws RemoteException {
            if (closed && code != RELEASE) return false;
            Parcel data = Parcel.obtain(), reply = Parcel.obtain();
            try {
                data.writeStrongBinder(this);
                data.writeDouble(time);
                data.writeDouble(duration);
                data.writeInt(paused ? 1 : 0);
                data.writeInt(ended ? 1 : 0);
                if (code == CLOCK && subtitleRows != 0) data.writeInt(subtitleRows);
                if (code == RELEASE) data.writeInt(outcome);
                if (code == RELEASE && subtitles != null) data.writeBundle(subtitles);
                if (!owner.transact(code, data, reply, 0)) return false;
                int state = reply.readInt();
                if (state == 2) {
                    synchronized (this) {
                        if (closed) return false;
                        renewal = reply.readBundle();
                        if (renewal == null) return false;
                    }
                }
                return !closed && (state == 1 || state == 2);
            } finally {
                if (code == RELEASE) {
                    close();
                    owner.unlinkToDeath(this, 0);
                }
                data.recycle(); reply.recycle();
            }
        }
    }
}
