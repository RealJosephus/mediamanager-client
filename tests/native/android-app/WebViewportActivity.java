// SPDX-License-Identifier: GPL-3.0-or-later
package dev.mediamanager.playback;

import android.app.Activity;
import android.content.Intent;
import android.graphics.PixelFormat;
import android.media.Image;
import android.media.ImageReader;
import android.os.Bundle;
import android.os.Process;
import android.os.SystemClock;
import android.util.Log;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.FrameLayout;
import java.nio.ByteBuffer;
import org.json.JSONObject;
import org.json.JSONTokener;

/** A real WebView and private compositor display with an image reader in
 * the immersive process. The emulator does not provide an OpenXR runtime. */
public final class WebViewportActivity extends Activity {
    private static final String BINDING = "_video0123456789abcdef0123456789abcdef";
    private FrameLayout panel;
    private WebView tab;
    private QuestWebDisplay screen;
    private int attempts;

    @Override public void onCreate(Bundle saved) {
        super.onCreate(saved);
        panel = new FrameLayout(this);
        setContentView(panel);
        tab = new WebView(this);
        panel.addView(tab);
        tab.getSettings().setJavaScriptEnabled(true);
        tab.getSettings().setMediaPlaybackRequiresUserGesture(false);
        tab.setWebViewClient(new WebViewClient() {
            @Override public void onPageFinished(WebView view, String url) { probe(); }
        });
        String html;
        try (java.io.InputStream file = getAssets().open("viewport.html");
             java.util.Scanner scanner = new java.util.Scanner(file, "UTF-8")) {
            html = scanner.useDelimiter("\\A").next();
        } catch (Exception failure) { throw new AssertionError(failure); }
        tab.loadDataWithBaseURL("https://viewport.example/", html, "text/html", "UTF-8", null);
    }

    private void probe() {
        tab.evaluateJavascript("window.ready && " + BINDING + "()", raw -> {
            try {
                Object value = new JSONTokener(raw).nextValue();
                JSONObject status = value instanceof String ? new JSONObject((String)value) : new JSONObject();
                if (!status.has("spatial")) {
                    if (++attempts > 150) throw new AssertionError("Page did not start: " + raw);
                    tab.postDelayed(this::probe, 100);
                    return;
                }
                JSONObject args = new JSONObject().put("binding", BINDING)
                    .put("document", status.getString("document")).put("media", status.getInt("media"))
                    .put("width", 320).put("height", 180).put("layout", new JSONObject().put("subtitleDistanceMetres", 2));
                screen = new QuestWebDisplay(this, tab, args, () -> screen = null);
                Intent intent = new Intent(this, Receiver.class).putExtra("sender", Process.myPid());
                screen.launch(intent);
                startActivityForResult(intent, 1);
            } catch (Exception failure) { throw new AssertionError(failure); }
        });
    }

    @Override protected void onActivityResult(int request, int code, Intent data) {
        super.onActivityResult(request, code, data);
        if (screen != null) screen.close(true);
        if (code != RESULT_OK || tab.getParent() != panel || tab.getAlpha() != 1)
            throw new AssertionError("The original tab was not restored");
        tab.evaluateJavascript("document.querySelector('video')===window.original && original.paused && " +
            "original.currentTime>=5 && original.controls && original.textTracks[0].mode==='showing' && " +
            "!document.documentElement.hasAttribute('data-mm-screen')", result -> {
                if (!"true".equals(result)) throw new AssertionError("Lost playback state on return");
                Log.i("MMViewport", "Restored web video, controls and captions");
                finish();
            });
    }

    public static final class Receiver extends Activity {
        @Override public void onCreate(Bundle saved) {
            super.onCreate(saved);
            new Thread(this::read, "Read web display").start();
        }

        private void read() {
            Intent intent = getIntent();
            if (intent.getIntExtra("sender", -1) == Process.myPid() || intent.getData() != null || intent.hasExtra("url"))
                throw new AssertionError("A separate process must receive only the display lease");
            try (QuestStreamService.Connection connection = new QuestStreamService.Connection(this);
                 ImageReader video = ImageReader.newInstance(320, 180, PixelFormat.RGBA_8888, 4);
                 ImageReader text = ImageReader.newInstance(512, 128, PixelFormat.RGBA_8888, 4)) {
                QuestStreamLease.Client client = connection.connect(intent.getStringExtra(QuestStreamLease.EXTRA), () -> {});
                Bundle source = client.open();
                if (!source.getBoolean("viewport") || source.size() != 1 || client.open() != null)
                    throw new AssertionError("The display lease was not private and single use");
                try (QuestWebFrames frames = new QuestWebFrames(client, text.getSurface())) {
                    frames.attach(video.getSurface());
                    int phase = 0;
                    int samples = 0, previous = -1;
                    boolean green = false, magenta = false, ink = false, clear = false;
                    long until = SystemClock.elapsedRealtime() + 20000;
                    while (SystemClock.elapsedRealtime() < until) {
                        Bundle state = frames.read();
                        if (state == null) throw new AssertionError("Display closed at phase " + phase);
                        try (Image frame = video.acquireLatestImage()) {
                            if (frame != null) {
                                Image.Plane plane = frame.getPlanes()[0];
                                ByteBuffer pixels = plane.getBuffer();
                                int i = plane.getRowStride() * 90 + plane.getPixelStride() * 160;
                                int r = pixels.get(i) & 255, g = pixels.get(i + 1) & 255, b = pixels.get(i + 2) & 255;
                                int rgb = (r << 16) | (g << 8) | b;
                                if (samples++ < 60 && rgb != previous) {
                                    Log.i("MMViewport", "Frame " + samples + " RGB " + r + "/" + g + "/" + b +
                                        " at " + state.getDouble("time") + "s, phase " + phase);
                                    previous = rgb;
                                }
                                green |= g > 200 && r < 50 && b < 50;
                                magenta |= r > 200 && g < 50 && b > 200;
                            }
                        }
                        try (Image subtitle = text.acquireLatestImage()) {
                            if (subtitle != null) {
                                Image.Plane plane = subtitle.getPlanes()[0];
                                int count = 0;
                                ByteBuffer pixels = plane.getBuffer();
                                for (int y = 0; y < 128; y++) for (int x = 0; x < 512; x++)
                                    if (pixels.get(y * plane.getRowStride() + x * plane.getPixelStride() + 3) != 0) count++;
                                ink |= count > 100;
                                clear |= ink && count == 0;
                            }
                        }
                        if (phase == 0 && green && ink && state.getBoolean("paused") && state.getBoolean("seekable")) {
                            frames.send(QuestStreamLease.PLAY, 0);
                            phase++;
                        } else if (phase == 1 && !state.getBoolean("paused") && state.getDouble("time") > .1) {
                            frames.send(QuestStreamLease.PAUSE, 0);
                            frames.send(QuestStreamLease.SEEK, 5);
                            phase++;
                        } else if (phase == 2 && state.getBoolean("paused") && state.getDouble("time") >= 5 && magenta && clear) {
                            phase++;
                            break;
                        }
                        SystemClock.sleep(32);
                    }
                    if (phase != 3) throw new AssertionError("Display phase " + phase + ", samples " + samples +
                        ", final RGB " + Integer.toHexString(previous) + ", frames " + green + "/" + magenta +
                        ", subtitles " + ink + "/" + clear);
                }
                client.finish(5, 10, true, false, QuestStreamLease.RETURNED);
                runOnUiThread(() -> { setResult(RESULT_OK); finish(); });
            } catch (Exception failure) { throw new AssertionError(failure); }
        }
    }
}
