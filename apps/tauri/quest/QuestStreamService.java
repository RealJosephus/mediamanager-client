// SPDX-License-Identifier: GPL-3.0-or-later
package dev.mediamanager.playback;

import android.app.Service;
import android.content.ComponentName;
import android.content.Context;
import android.content.Intent;
import android.content.ServiceConnection;
import android.os.IBinder;
import java.io.IOException;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;

/** Keep the library process bound to the visible decoder through the final clock update. */
public final class QuestStreamService extends Service {
    // Only opaque, single-use keys pass through Android. Never persist URLs or revive a
    // grant after process death. A different action also prevents reuse of a cached binding.
    private static final ConcurrentHashMap<String, QuestStreamLease> pending = new ConcurrentHashMap<>();

    static void offer(String key, QuestStreamLease lease) {
        if (pending.putIfAbsent(key, lease) != null) throw new IllegalStateException("Duplicate movie handoff");
    }

    static void withdraw(String key, QuestStreamLease lease) { pending.remove(key, lease); }

    @Override public IBinder onBind(Intent intent) {
        String key = intent.getAction();
        return key == null ? null : pending.remove(key);
    }

    static final class Connection implements ServiceConnection, AutoCloseable {
        private final Context context;
        private final CountDownLatch ready = new CountDownLatch(1);
        private volatile IBinder owner;
        private boolean registered;

        Connection(Context context) { this.context = context.getApplicationContext(); }

        // Invoked on the movie worker. ServiceConnection callbacks use the main thread.
        QuestStreamLease.Client connect(String key, Runnable cancel) throws IOException {
            if (key == null || key.isEmpty()) throw new IOException("Missing movie handoff");
            Intent request = new Intent(context, QuestStreamService.class).setAction(key);
            boolean accepted = context.bindService(request, this, Context.BIND_AUTO_CREATE);
            registered = true;
            if (!accepted) throw new IOException("Cannot bind to the movie library");
            try {
                if (!ready.await(15, TimeUnit.SECONDS)) throw new IOException("Movie library did not respond");
            } catch (InterruptedException interrupted) {
                Thread.currentThread().interrupt();
                throw new IOException("Movie handoff interrupted", interrupted);
            }
            IBinder service = owner;
            if (service == null) throw new IOException("The movie session has ended");
            return new QuestStreamLease.Client(service, cancel);
        }

        @Override public void onServiceConnected(ComponentName name, IBinder service) {
            owner = service;
            ready.countDown();
        }

        @Override public void onServiceDisconnected(ComponentName name) { owner = null; ready.countDown(); }
        @Override public void onBindingDied(ComponentName name) { onServiceDisconnected(name); }
        @Override public void onNullBinding(ComponentName name) { onServiceDisconnected(name); }

        @Override public void close() {
            if (registered) {
                registered = false;
                context.unbindService(this);
            }
        }
    }
}
