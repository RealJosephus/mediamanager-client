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
    // The release parcel carries only an integer. Never relay decoder messages,
    // HTTP reason phrases, signed URLs or headers to the library process.
    static int streamFailure(Throwable error) {
        String message = error.getMessage();
        return message != null && message.matches("media-http-[45][0-9]{2}")
            ? Integer.parseInt(message.substring("media-http-".length())) : STREAM_FAILED;
    }

    static String networkError(int outcome) {
        if (outcome == RETURNED || outcome == VIEW_FAILED) return null;
        return outcome >= 400 && outcome <= 599 ? "media-http-" + outcome : "media-open";
    }

    static final String EXTRA = "dev.mediamanager.playback.streamLease";
    private static final int OPEN = FIRST_CALL_TRANSACTION, CLOCK = OPEN + 1, RELEASE = OPEN + 2, CANCEL = OPEN + 3;
    private static final int SCREEN = CANCEL + 1;
    static final int ATTACH = 1, READ = 2, PLAY = 3, PAUSE = 4, SEEK = 5, DETACH = 6;
    private Bundle source;
    private String pendingKey;
    private IBinder decoder;
    private boolean revoked, released;
    private final long expiresAtMs;
    private Listener listener;
    private Clock clock;

    static final class Clock {
        final double time, duration;
        final boolean paused, ended;
        Clock(double time, double duration, boolean paused, boolean ended) {
            this.time = time;
            this.duration = duration;
            this.paused = paused;
            this.ended = ended;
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
        this.expiresAtMs = expiresAtMs;
        this.clock = clock;
        this.listener = listener;
    }

    synchronized Clock clock() { return clock; }
    synchronized boolean claimed() { return decoder != null; }
    private boolean valid() { return !released && !revoked && System.currentTimeMillis() < expiresAtMs; }

    synchronized void attachTo(Intent request) {
        if (!valid() || pendingKey != null || decoder != null) throw new IllegalStateException("Invalid movie handoff");
        pendingKey = UUID.randomUUID().toString();
        QuestStreamService.offer(pendingKey, this);
        request.putExtra(EXTRA, pendingKey);
    }

    synchronized void revoke() {
        revoked = true;
        source = null;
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
            double time = data.readDouble(), duration = data.readDouble();
            boolean paused = data.readInt() != 0, ended = data.readInt() != 0;
            clock = new Clock(Double.isFinite(time) && time >= 0 ? time : clock.time,
                Double.isFinite(duration) && duration > 0 ? duration : clock.duration, paused, ended);
            if (code == RELEASE) finish(data.readInt());
            else if (valid()) listener.sampled(this);
            reply.writeInt(valid() ? 1 : 0);
        }
        return true;
    }

    /** Held by the decoder until after its surfaces and libmpv have been released. */
    static final class Client extends Binder implements IBinder.DeathRecipient {
        private final IBinder owner;
        private final Runnable cancel;
        Client(IBinder owner, Runnable cancel) { this.owner = owner; this.cancel = cancel; }

        @Override public void binderDied() { cancel.run(); }

        @Override protected boolean onTransact(int code, Parcel data, Parcel reply, int flags) throws RemoteException {
            if (code != CANCEL) return super.onTransact(code, data, reply, flags);
            if (getCallingUid() != Process.myUid()) throw new SecurityException("Private playback session");
            cancel.run();
            return true;
        }

        Bundle open() throws RemoteException {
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
            return report(CLOCK, time, duration, paused, ended, RETURNED);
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
            report(RELEASE, time, duration, paused, ended, outcome);
        }

        private boolean report(int code, double time, double duration, boolean paused, boolean ended, int outcome) throws RemoteException {
            Parcel data = Parcel.obtain(), reply = Parcel.obtain();
            try {
                data.writeStrongBinder(this);
                data.writeDouble(time);
                data.writeDouble(duration);
                data.writeInt(paused ? 1 : 0);
                data.writeInt(ended ? 1 : 0);
                if (code == RELEASE) data.writeInt(outcome);
                return owner.transact(code, data, reply, 0) && reply.readInt() != 0;
            } finally {
                if (code == RELEASE) owner.unlinkToDeath(this, 0);
                data.recycle(); reply.recycle();
            }
        }
    }
}
