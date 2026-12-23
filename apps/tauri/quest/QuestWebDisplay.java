// SPDX-License-Identifier: GPL-3.0-or-later
package dev.mediamanager.playback;

import android.app.Activity;
import android.app.Presentation;
import android.content.Intent;
import android.hardware.display.DisplayManager;
import android.hardware.display.VirtualDisplay;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.os.SystemClock;
import android.view.Surface;
import android.view.View;
import android.view.ViewGroup;
import android.view.WindowManager;
import android.webkit.WebView;
import android.widget.FrameLayout;
import java.util.ArrayDeque;
import java.util.concurrent.FutureTask;
import java.util.concurrent.TimeUnit;
import org.json.JSONObject;
import org.json.JSONTokener;

/** Keep the original site renderer, cookies, audio and clock in the owning
 * process. The display has no input devices, mirroring or secure output. */
final class QuestWebDisplay implements QuestStreamLease.Viewport {
    private final Handler ui = new Handler(Looper.getMainLooper());
    private final Activity host;
    private final WebView view;
    private final String binding, prefix;
    private final int width, height;
    private final boolean subtitles;
    private final Runnable onReturn;
    private final ArrayDeque<String> commands = new ArrayDeque<>();
    private final QuestStreamLease lease;
    private VirtualDisplay display;
    private Presentation presentation;
    private View curtain;
    private Surface producer;
    private ViewGroup parent;
    private ViewGroup.LayoutParams layout;
    private int index;
    private float oldX, oldY, alpha;
    private volatile boolean closed;
    private static final class Sample {
        final int generation;
        final Bundle values;
        final long updated = SystemClock.elapsedRealtime();
        Sample(int generation, Bundle values) { this.generation = generation; this.values = values; }
    }

    // Atomically publish the clock, caption and identity of the attached
    // display. A detached compositor has no readable or controllable player.
    private volatile Sample current;
    private int revision;

    QuestWebDisplay(Activity host, WebView view, JSONObject args, Runnable onReturn) throws Exception {
        this.host = host;
        this.view = view;
        this.onReturn = onReturn;
        binding = args.getString("binding");
        String document = args.getString("document");
        long media = args.getLong("media");
        if (!binding.matches("_video[0-9a-f]{32}") || !document.matches("[0-9]{1,10}(-[0-9]{1,10}){3}") || media < 0)
            throw new IllegalArgumentException("Invalid web frame binding");
        prefix = "{action:'space',document:'" + document + "',media:" + media + ",op:";
        width = args.getInt("width");
        height = args.getInt("height");
        subtitles = !args.getJSONObject("layout").isNull("subtitleDistanceMetres");
        Bundle source = new Bundle();
        source.putBoolean("viewport", true);
        lease = new QuestStreamLease(source, Long.MAX_VALUE, new QuestStreamLease.Clock(0, 0, true, false), this);
    }

    boolean owns(WebView candidate) { return !closed && candidate == view; }

    void launch(Intent intent) {
        intent.putExtra("webViewport", true);
        lease.attachTo(intent);
        ui.postDelayed(() -> { if (!closed && !lease.claimed()) close(true); }, 20000);
    }

    private void connect(Surface surface) {
        if (closed || surface == null || !surface.isValid() || display != null || !(view.getParent() instanceof ViewGroup))
            throw new IllegalStateException("The tab was detached");
        producer = surface;
        DisplayManager manager = host.getSystemService(DisplayManager.class);
        display = manager.createVirtualDisplay("Web viewport", width, height, 160, producer,
            DisplayManager.VIRTUAL_DISPLAY_FLAG_OWN_CONTENT_ONLY | DisplayManager.VIRTUAL_DISPLAY_FLAG_PRESENTATION);
        if (display == null) throw new IllegalStateException("Cannot create the viewport display");
        Presentation window = new Presentation(host, display.getDisplay(), android.R.style.Theme_Material_NoActionBar_Fullscreen);
        presentation = window;
        window.setOnDismissListener(ignored -> { if (presentation == window) close(true); });
        window.getWindow().addFlags(WindowManager.LayoutParams.FLAG_NOT_TOUCHABLE |
            WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE | WindowManager.LayoutParams.FLAG_HARDWARE_ACCELERATED);
        parent = (ViewGroup)view.getParent();
        layout = view.getLayoutParams();
        index = parent.indexOfChild(view);
        oldX = view.getTranslationX();
        oldY = view.getTranslationY();
        alpha = view.getAlpha();
        parent.removeView(view);
        view.setTranslationX(0);
        view.setTranslationY(0);
        // A transparent WebView can skip compositing entirely while paused. Keep the renderer
        // drawable, but cover it until Chromium has committed the new viewport and its CSS.
        FrameLayout output = new FrameLayout(window.getContext());
        curtain = new View(window.getContext());
        curtain.setBackgroundColor(android.graphics.Color.BLACK);
        view.setAlpha(1);
        view.setVisibility(View.VISIBLE);
        output.addView(view, new FrameLayout.LayoutParams(-1, -1));
        output.addView(curtain, new FrameLayout.LayoutParams(-1, -1));
        window.setContentView(output, new ViewGroup.LayoutParams(-1, -1));
        window.show();
        window.getWindow().setLayout(-1, -1);
        view.onResume();
        int generation = ++revision;
        current = new Sample(generation, new Bundle());
        view.postOnAnimation(() -> evaluate(generation, "'enter',subtitles:" + subtitles));
    }

    private void evaluate(int generation, String operation) {
        if (closed || revision != generation || display == null) return;
        view.evaluateJavascript(binding + "(" + prefix + operation + "})", raw -> {
            if (closed || revision != generation || display == null) return;
            try {
                Object value = new JSONTokener(raw).nextValue();
                if (!(value instanceof String) || ((String)value).length() > 32768) throw new IllegalStateException();
                JSONObject json = new JSONObject((String)value);
                double time = json.getDouble("time"), duration = json.getDouble("duration");
                if (!Double.isFinite(time) || !Double.isFinite(duration) || time < 0 || duration < 0)
                    throw new IllegalStateException();
                Bundle sample = new Bundle();
                sample.putDouble("time", time);
                sample.putDouble("duration", duration);
                sample.putBoolean("paused", json.getBoolean("paused"));
                sample.putBoolean("ended", json.getBoolean("ended"));
                sample.putBoolean("seekable", json.getBoolean("seekable"));
                String caption = json.optString("caption", "");
                if (subtitles && caption.length() <= 4096) sample.putString("caption", caption);
                current = new Sample(generation, sample);
                if (curtain != null && operation.startsWith("'enter'")) {
                    view.postVisualStateCallback(generation, new WebView.VisualStateCallback() {
                        @Override public void onComplete(long id) {
                            if (closed || id != revision || curtain == null) return;
                            curtain.setVisibility(View.GONE);
                            curtain = null;
                            view.postInvalidateOnAnimation();
                        }
                    });
                }
            } catch (Exception failure) {
                close(true);
                return;
            }
            ui.postDelayed(() -> {
                if (closed || revision != generation) return;
                evaluate(generation, commands.isEmpty() ? "'read'" : commands.removeFirst());
            }, commands.isEmpty() ? 32 : 0);
        });
    }

    private void disconnect(boolean restore) {
        current = null;
        ++revision;
        curtain = null;
        commands.clear();
        if (presentation != null) {
            Presentation old = presentation;
            presentation = null;
            if (parent != null && view.getParent() instanceof ViewGroup) ((ViewGroup)view.getParent()).removeView(view);
            old.dismiss();
        }
        if (display != null) { display.release(); display = null; }
        if (producer != null) { producer.release(); producer = null; }
        if (restore && !host.isDestroyed() && parent != null) {
            view.setTranslationX(oldX);
            view.setTranslationY(oldY);
            view.setAlpha(alpha);
            parent.addView(view, Math.min(index, parent.getChildCount()), layout);
            view.evaluateJavascript("typeof " + binding + "==='function'&&" + binding + "(" + prefix + "'leave'})", null);
        }
        parent = null;
    }

    void close(boolean restore) {
        if (closed) return;
        closed = true;
        try { disconnect(restore); }
        finally { lease.revoke(); onReturn.run(); }
    }

    @Override public Bundle update(int op, Surface surface, double seconds) {
        if (closed) { if (surface != null) surface.release(); return null; }
        if (op == QuestStreamLease.ATTACH || op == QuestStreamLease.DETACH) {
            FutureTask<Boolean> transition = new FutureTask<>(() -> {
                if (closed) { if (surface != null) surface.release(); return false; }
                try {
                    if (op == QuestStreamLease.ATTACH) connect(surface);
                    else disconnect(true);
                    return true;
                } catch (RuntimeException error) {
                    if (producer != surface && surface != null) surface.release();
                    close(true);
                    return false;
                }
            });
            ui.post(transition);
            try { return transition.get(5, TimeUnit.SECONDS) ? new Bundle() : null; }
            catch (Exception timeout) { ui.post(() -> close(true)); return null; }
        }
        Sample sample = current;
        if (sample == null) return null;
        if (SystemClock.elapsedRealtime() - sample.updated > 5000) {
            ui.post(() -> { if (revision == sample.generation) close(true); });
            return null;
        }
        if (op != QuestStreamLease.READ) {
            String command = op == QuestStreamLease.PLAY ? "'play'" : op == QuestStreamLease.PAUSE ? "'pause'" : "'seek',seconds:" + seconds;
            ui.post(() -> {
                if (closed || revision != sample.generation || display == null) return;
                // Keep the last target and transport state in input order. A
                // trigger drag can outpace JavaScript and must keep its endpoint.
                commands.removeIf(prior -> prior.startsWith("'seek'") == (op == QuestStreamLease.SEEK));
                commands.addLast(command);
            });
        }
        return sample.values;
    }

    @Override public void sampled(QuestStreamLease value) {}
    @Override public void finished(QuestStreamLease value, int result) { ui.post(() -> close(true)); }
}
