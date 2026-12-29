package dev.mediamanager.playback;

import android.content.Intent;
import android.os.Bundle;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicInteger;

/** Uses the same Binder/Parcel calls as the private decoder Activity. */
final class QuestStreamLeaseCheck {
    static void run() throws Exception {
        QuestControlsCheck.run();
        for (String message : new String[]{null, "media-http-302", "media-http-600", "media-http-403 Private",
                "https://owner.example/issued?session=fixture: media-http-401", "media-http-404\n",
                "https://owner.example/issued?session=fixture: media-open", "media-decoder Private"}) {
            int result = QuestStreamLease.streamFailure(new IllegalStateException(message));
            if (result != QuestStreamLease.STREAM_FAILED || !"native-playback-unavailable".equals(QuestStreamLease.networkError(result)))
                throw new AssertionError("Untrusted decoder text in the release result");
        }
        for (int status : new int[]{400, 401, 403, 408, 429, 503, 599}) {
            String code = "media-http-" + status;
            int result = QuestStreamLease.streamFailure(new IllegalStateException(code));
            if (result != status || !code.equals(QuestStreamLease.networkError(result)))
                throw new AssertionError("Lost the media response status");
        }
        if (QuestStreamLease.networkError(QuestStreamLease.RETURNED) != null ||
                QuestStreamLease.networkError(QuestStreamLease.VIEW_FAILED) != null)
            throw new AssertionError("A view failure must not invalidate the media grant");
        Bundle stream = new Bundle();
        stream.putString("fontLease", "subtitle-fonts-012345678901234567");
        stream.putString("url", "https://owner.example/issued?session=fixture");
        stream.putString("subtitleSource", "{\"url\":\"https://owner.example/sub?session=fixture\"}");
        QuestStreamLease.Clock initial = new QuestStreamLease.Clock(5, 90, false, false);
        AtomicInteger returned = new AtomicInteger(-1);
        QuestStreamLease.Listener outcomes = new QuestStreamLease.Listener() {
            public void sampled(QuestStreamLease lease) {}
            public void finished(QuestStreamLease lease, int outcome) {
                if (!returned.compareAndSet(-1, outcome)) throw new AssertionError("Repeated headset return");
            }
        };
        for (String code : new String[]{"media-open", "media-format", "media-decoder", "media-audio-output", "media-video-output",
                "media-memory", "media-decoder-load", "expired", "forbidden", "unauthorized", "configuration-changed", "playback-limit"}) {
            returned.set(-1);
            QuestStreamLease grant = new QuestStreamLease(stream, Long.MAX_VALUE, initial, outcomes);
            QuestStreamLease.Client client = new QuestStreamLease.Client(grant, () -> {});
            if (client.open() == null) throw new AssertionError("Missing grant for " + code);
            grant.failUnclaimedView();
            if (returned.get() != -1) throw new AssertionError("The launch timeout revoked a claimed decoder");
            client.finish(19.25, 90, true, false, QuestStreamLease.streamFailure(new IllegalStateException(code)));
            if (!code.equals(QuestStreamLease.networkError(returned.get())) || grant.clock().time != 19.25 || !grant.clock().paused)
                throw new AssertionError("Lost media failure or final clock for " + code);
        }
        AtomicInteger samples = new AtomicInteger(), releases = new AtomicInteger();
        AtomicBoolean failed = new AtomicBoolean(), cancelled = new AtomicBoolean();
        QuestStreamLease.Listener listener = new QuestStreamLease.Listener() {
            public void sampled(QuestStreamLease lease) { samples.incrementAndGet(); }
            public void finished(QuestStreamLease lease, int outcome) { failed.set(outcome == QuestStreamLease.STREAM_FAILED); releases.incrementAndGet(); }
        };
        QuestStreamLease lease = new QuestStreamLease(stream, Long.MAX_VALUE, initial, listener);
        QuestStreamService service = new QuestStreamService();
        returned.set(-1);
        QuestStreamLease delayed = new QuestStreamLease(stream, Long.MAX_VALUE, initial, outcomes);
        Intent launch = new Intent();
        delayed.attachTo(launch);
        delayed.failUnclaimedView();
        delayed.failUnclaimedView();
        if (returned.get() != QuestStreamLease.VIEW_FAILED || delayed.clock() != initial ||
                service.onBind(new Intent(launch.getStringExtra(QuestStreamLease.EXTRA))) != null ||
                new QuestStreamLease.Client(delayed, () -> {}).open() != null)
            throw new AssertionError("An unclaimed launch changed the clock or retained access to the stream");
        Intent request = new Intent();
        lease.attachTo(request);
        String key = request.getStringExtra(QuestStreamLease.EXTRA);
        if (key == null || request.getExtras().size() != 1) throw new AssertionError("Unexpected handoff data");
        Intent binding = new Intent(key);
        android.os.IBinder offered = service.onBind(binding);
        if (offered != lease || service.onBind(binding) != null) throw new AssertionError("Replayed service key");
        QuestStreamLease.Client player = new QuestStreamLease.Client(offered, () -> cancelled.set(true));
        Bundle grant = player.open();
        if (!stream.getString("fontLease").equals(grant.getString("fontLease")))
            throw new AssertionError("Missing the private font lease");
        if (!stream.getString("url").equals(grant.getString("url")) ||
            !stream.getString("subtitleSource").equals(grant.getString("subtitleSource"))) throw new AssertionError("Wrong source");
        QuestStreamLease.Client stale = new QuestStreamLease.Client(lease, () -> {});
        if (stale.open() != null || stale.sample(81, 90, false, true)) throw new AssertionError("Second claimant");
        if (!player.sample(26.5, 90, true, false, 1 << 29) || samples.get() != 1 ||
            lease.clock().subtitleRows != 1 << 29 ||
            lease.clock().time != 26.5 || !lease.clock().paused) throw new AssertionError("Wrong clock");
        if (!player.sample(Double.NaN, Double.POSITIVE_INFINITY, true, false) ||
            lease.clock().subtitleRows != 0 ||
            lease.clock().time != 26.5 || lease.clock().duration != 90) throw new AssertionError("Lost a valid clock");
        if (!player.sample(0, 0, true, false) || lease.clock().time != 0 || lease.clock().duration != 90)
            throw new AssertionError("Cannot seek to the beginning");
        lease.revoke();
        if (!cancelled.get() || releases.get() != 0 || player.sample(27, 90, true, false) || lease.clock().time != 0)
            throw new AssertionError("A revoked decoder still owns the source or released its stage too early");
        player.finish(27.5, 90, true, false, QuestStreamLease.RETURNED);
        lease.revoke();
        if (releases.get() != 1 || failed.get() || lease.clock().time != 27.5 || stale.open() != null)
            throw new AssertionError("Wrong final clock or repeated release");
        QuestStreamLease expired = new QuestStreamLease(stream, System.currentTimeMillis() - 1, initial, listener);
        if (new QuestStreamLease.Client(expired, () -> {}).open() != null) throw new AssertionError("Expired stream opened");
        QuestStreamLease unclaimed = new QuestStreamLease(stream, Long.MAX_VALUE, initial, listener);
        Intent unused = new Intent();
        unclaimed.attachTo(unused);
        unclaimed.revoke();
        if (service.onBind(new Intent(unused.getStringExtra(QuestStreamLease.EXTRA))) != null)
            throw new AssertionError("Unclaimed service key survived revocation");
        if (new QuestStreamLease.Client(unclaimed, () -> {}).open() != null) throw new AssertionError("Revoked stream reopened");
        QuestStreamLease orphan = new QuestStreamLease(stream, Long.MAX_VALUE, initial, listener);
        if (new QuestStreamLease.Client(orphan, () -> {}).open() == null) throw new AssertionError("Missing grant");
        orphan.binderDied();
        if (!failed.get() || releases.get() != 3 || orphan.claimed()) throw new AssertionError("Orphan decoder");
        for (boolean withSidecar : new boolean[]{true, false}) {
            long until = System.currentTimeMillis() + 30000;
            String url = "https://owner.example/new", sub = "{\"url\":\"" + url + ".idx?index\",\"vobSub\":{\"url\":\"" +
                    url + ".sub?payload\",\"track\":1}}";
            Bundle original = new Bundle(stream);
            if (!withSidecar) original.remove("subtitleSource");
            QuestStreamLease rotating = new QuestStreamLease(original, until, initial, listener);
            QuestStreamLease.Client viewer = new QuestStreamLease.Client(rotating, () -> {});
            if (rotating.renew(until, until + 1000, url, sub)) throw new AssertionError("Unclaimed renewal");
            Bundle source = viewer.open();
            if (rotating.renew(until + 1, until + 1000, url, sub) || rotating.renew(until, until, url, sub) ||
                    withSidecar && rotating.renew(until, until + 1000, url, null))
                throw new AssertionError("Renewed the wrong grant or dropped a selected caption");
            if (!rotating.renew(until, until + 1000, url, sub) || rotating.decoderDeadline() != until ||
                    rotating.renew(until, until + 2000, url, sub) ||
                    new QuestStreamLease.Client(rotating, () -> {}).sample(19, 90, false, false))
                throw new AssertionError("A second decoder or address displaced the pending renewal");
            if (!viewer.sample(17, 90, true, false) || rotating.decoderDeadline() != until + 1000 ||
                    !viewer.updateSource(source) || viewer.updateSource(source) ||
                    !stream.getString("fontLease").equals(source.getString("fontLease")) ||
                    !url.equals(source.getString("url")) || (withSidecar ? !sub.equals(source.getString("subtitleSource"))
                        : source.containsKey("subtitleSource")) || rotating.renew(until, until + 2000, url, sub))
                throw new AssertionError("Renewal did not preserve the current movie and caption authorization");
            if (!rotating.renew(until + 1000, until + 2000, url + "/later", sub)) throw new AssertionError("Second renewal");
            // Exercise cancellation both before delivery and after the
            // replacement crossed Binder but before the decoder reopened it.
            if (withSidecar && !viewer.sample(18, 90, true, false)) throw new AssertionError("No second delivery");
            rotating.revoke();
            if (viewer.sample(18, 90, true, false) || viewer.updateSource(source) || !url.equals(source.getString("url")))
                throw new AssertionError("Retained a queued address after revocation");
            viewer.finish(18, 90, true, false, QuestStreamLease.RETURNED);
        }
        long deadline = System.currentTimeMillis() + 30000;
        QuestStreamLease terminal = new QuestStreamLease(stream, deadline, initial, listener);
        QuestStreamLease.Client ending = new QuestStreamLease.Client(terminal, () -> {});
        if (ending.open() == null || !ending.sample(90, 90, true, true) ||
                terminal.renew(deadline, deadline + 1000, stream.getString("url"), stream.getString("subtitleSource")) ||
                ending.sample(0, 0, true, false)) throw new AssertionError("Revived a completed movie");
        ending.finish(0, 0, true, false, QuestStreamLease.RETURNED);
        if (!terminal.clock().ended || terminal.clock().time != 90 || terminal.clock().duration != 90 || terminal.claimed())
            throw new AssertionError("Decoder teardown replaced its terminal clock");
    }
}
