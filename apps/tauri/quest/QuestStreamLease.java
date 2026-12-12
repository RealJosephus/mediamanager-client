package dev.mediamanager.playback;

import android.content.Intent;
import android.os.Binder;
import android.os.Bundle;
import android.os.IBinder;
import android.os.Parcel;
import android.os.Process;
import android.os.RemoteException;
import java.util.UUID;

/** One flat-to-OpenXR handoff, claimed through a private bound service. */
final class QuestStreamLease extends Binder implements IBinder.DeathRecipient {
    static final int RETURNED = 0, VIEW_FAILED = 1, STREAM_FAILED = 2;
    static final String EXTRA = "dev.mediamanager.playback.streamLease";
    private static final int OPEN = FIRST_CALL_TRANSACTION, CLOCK = OPEN + 1, RELEASE = OPEN + 2, CANCEL = OPEN + 3;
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

    @Override protected synchronized boolean onTransact(int code, Parcel data, Parcel reply, int flags) throws RemoteException {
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
