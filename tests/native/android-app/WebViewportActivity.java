// SPDX-License-Identifier: GPL-3.0-or-later
package dev.mediamanager.playback;

import android.app.Activity;
import android.content.Intent;
import android.graphics.Bitmap;
import android.graphics.Color;
import android.graphics.PixelFormat;
import android.graphics.Rect;
import android.media.Image;
import android.media.ImageReader;
import android.os.Bundle;
import android.os.Process;
import android.os.SystemClock;
import android.util.Log;
import android.view.PixelCopy;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.FrameLayout;
import java.nio.ByteBuffer;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import org.json.JSONObject;
import org.json.JSONTokener;

/** A real WebView and private compositor display with an image reader in
 * the immersive process. The emulator does not provide an OpenXR runtime. */
public final class WebViewportActivity extends Activity {
    private static final String BINDING = "_video0123456789abcdef0123456789abcdef";
    private FrameLayout panel;
    private WebView tab;
    private QuestWebDisplay screen;
    private boolean protectionCheck;
    private int attempts;
    private final int[] reference = new int[2];

    @Override public void onCreate(Bundle saved) {
        super.onCreate(saved);
        panel = new FrameLayout(this);
        setContentView(panel);
        tab = new WebView(this);
        panel.addView(tab);
        tab.getSettings().setJavaScriptEnabled(true);
        tab.getSettings().setMediaPlaybackRequiresUserGesture(false);
        tab.setWebViewClient(new WebViewClient() {
            @Override public void onPageFinished(WebView view, String url) { sampleReference(0); }
        });
        String html;
        try (java.io.InputStream file = getAssets().open("viewport.html");
             java.util.Scanner scanner = new java.util.Scanner(file, "UTF-8")) {
            html = scanner.useDelimiter("\\A").next();
        } catch (Exception failure) { throw new AssertionError(failure); }
        tab.loadDataWithBaseURL("https://viewport.example/", html, "text/html", "UTF-8", null);
    }

    // Sample the original WebView with its own decoder and color conversion.
    // The test compares these values with the compositor output, never a CSS swatch.
    private void sampleReference(int phase) {
        if (++attempts > 160) throw new AssertionError("Could not sample reference video at phase " + phase);
        tab.evaluateJavascript("window.ready && original.paused && original.readyState >= 2", ready -> {
            if (!"true".equals(ready) || tab.getWidth() == 0 || tab.getHeight() == 0) {
                tab.postDelayed(() -> sampleReference(phase), 80);
                return;
            }
            int[] origin = new int[2];
            tab.getLocationInWindow(origin);
            int x = origin[0] + tab.getWidth() / 2, y = origin[1] + tab.getHeight() / 2;
            Bitmap pixel = Bitmap.createBitmap(1, 1, Bitmap.Config.ARGB_8888);
            PixelCopy.request(getWindow(), new Rect(x, y, x + 1, y + 1), pixel, result -> {
                int color = pixel.getPixel(0, 0);
                pixel.recycle();
                if (result != PixelCopy.SUCCESS || !picture(color, phase)) {
                    tab.postDelayed(() -> sampleReference(phase), 80);
                    return;
                }
                reference[phase] = color;
                Log.i("MMViewport", "Original video phase " + phase + " RGB " + Integer.toHexString(color));
                attempts = 0;
                if (phase == 0) tab.evaluateJavascript("referenceSeek(5)", ignored -> sampleReference(1));
                else tab.evaluateJavascript("cover();referenceSeek(0)", ignored -> probe());
            }, tab.getHandler());
        });
    }

    private static boolean picture(int rgb, int phase) {
        int r = Color.red(rgb), g = Color.green(rgb), b = Color.blue(rgb);
        return phase == 0 ? g > 200 && g - Math.max(r, b) > 150 : Math.min(r, b) > 200 && Math.min(r, b) - g > 150;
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
                Intent intent = new Intent(this, Receiver.class).putExtra("sender", Process.myPid()).putExtra("protection", protectionCheck);
                screen.launch(intent);
                startActivityForResult(intent, protectionCheck ? 2 : 1);
            } catch (Exception failure) { throw new AssertionError(failure); }
        });
    }

    @Override protected void onActivityResult(int request, int code, Intent data) {
        super.onActivityResult(request, code, data);
        if (screen != null) screen.close(true);
        if (code != RESULT_OK || tab.getParent() != panel || tab.getAlpha() != 1)
            throw new AssertionError("The original tab was not restored");
        if (request == 2) {
            tab.evaluateJavascript("document.querySelector('video')===window.original && original.paused && " +
                "original.currentTime>=7.9 && original.controls && original.textTracks[0].mode==='showing' && " +
                "!document.documentElement.hasAttribute('data-mm-screen') && JSON.parse(" + BINDING + "()).video==='protected'", result -> {
                    if (!"true".equals(result)) throw new AssertionError("The protected video did not return to the original tab");
                    Log.i("MMViewport", "Protection event revoked the display and restored the original video");
                    finish();
                });
            return;
        }
        int[] output = data.getIntArrayExtra("samples");
        if (output == null || output.length != 10) throw new AssertionError("Incomplete display samples");
        for (int i = 0; i < output.length; i++) {
            int expected = reference[i / 5], actual = output[i];
            for (int shift = 0; shift < 24; shift += 8)
                if (Math.abs(((expected >> shift) & 255) - ((actual >> shift) & 255)) > 2)
                    throw new AssertionError("Display sample " + i + " " + Integer.toHexString(actual) +
                        " differs from original " + Integer.toHexString(expected));
        }
        tab.evaluateJavascript("document.querySelector('video')===window.original && original.paused && " +
            "original.currentTime>=5 && original.controls && original.textTracks[0].mode==='showing' && " +
            "!document.documentElement.hasAttribute('data-mm-screen')", result -> {
                if (!"true".equals(result)) throw new AssertionError("Lost playback state on return");
                Log.i("MMViewport", "Restored web video, controls and captions");
                protectionCheck = true;
                attempts = 0;
                tab.evaluateJavascript("original.addEventListener('seeked',()=>{" +
                    "if(original.currentTime>=7.9)original.dispatchEvent(new Event('encrypted'))})", ignored -> probe());
            });
    }

    public static final class Receiver extends Activity {
        @Override public void onCreate(Bundle saved) {
            super.onCreate(saved);
            new Thread(this::read, "Read web display").start();
        }

        private void read() {
            Intent intent = getIntent();
            int[] output = new int[10];
            if (intent.getIntExtra("sender", -1) == Process.myPid() || intent.getData() != null || intent.hasExtra("url"))
                throw new AssertionError("A separate process must receive only the display lease");
            try (QuestStreamService.Connection connection = new QuestStreamService.Connection(this);
                 ImageReader video = ImageReader.newInstance(320, 180, PixelFormat.RGBA_8888, 4);
                 ImageReader text = ImageReader.newInstance(512, 128, PixelFormat.RGBA_8888, 4)) {
                CountDownLatch cancelled = new CountDownLatch(1);
                QuestStreamLease.Client client = connection.connect(intent.getStringExtra(QuestStreamLease.EXTRA), cancelled::countDown);
                Bundle source = client.open();
                if (!source.getBoolean("viewport") || source.size() != 1 || client.open() != null)
                    throw new AssertionError("The display lease was not private and single use");
                if (intent.getBooleanExtra("protection", false)) {
                    try (QuestWebFrames frames = new QuestWebFrames(client, text.getSurface())) {
                        frames.attach(video.getSurface());
                        long until = SystemClock.elapsedRealtime() + 10000;
                        while (SystemClock.elapsedRealtime() < until && !frames.read().getBoolean("seekable")) SystemClock.sleep(32);
                        if (!frames.read().getBoolean("seekable")) throw new AssertionError("No second display");
                        frames.send(QuestStreamLease.SEEK, 8);
                        if (!cancelled.await(5, TimeUnit.SECONDS) || frames.read() != null ||
                                client.screen(QuestStreamLease.PLAY, null, 0) != null)
                            throw new AssertionError("A protected video remained accessible");
                    }
                    client.finish(8, 10, true, false, QuestStreamLease.RETURNED);
                    runOnUiThread(() -> { setResult(RESULT_OK); finish(); });
                    return;
                }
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
                                }
                                previous = rgb;
                                if ((phase == 0 || phase == 2) && picture(rgb, phase / 2)) {
                                    for (int point = 0; point < 5; point++) {
                                        int x = point == 0 ? 160 : point % 2 == 1 ? 48 : 272;
                                        int y = point == 0 ? 90 : point < 3 ? 36 : 144;
                                        int offset = plane.getRowStride() * y + plane.getPixelStride() * x;
                                        output[phase / 2 * 5 + point] = Color.rgb(pixels.get(offset) & 255,
                                            pixels.get(offset + 1) & 255, pixels.get(offset + 2) & 255);
                                    }
                                    if (phase == 0) green = true;
                                    else magenta = true;
                                }
                            }
                        }
                        try (Image subtitle = text.acquireLatestImage()) {
                            if (subtitle != null) {
                                int count = captionPixels(subtitle);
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
                if (client.screen(QuestStreamLease.READ, null, 0) != null ||
                    client.screen(QuestStreamLease.SEEK, null, 7) != null)
                    throw new AssertionError("A detached display retained its clock or accepted a seek");
                replaceDisplay(client);
                client.finish(5, 10, true, false, QuestStreamLease.RETURNED);
                runOnUiThread(() -> { setResult(RESULT_OK, new Intent().putExtra("samples", output)); finish(); });
            } catch (Exception failure) { throw new AssertionError(failure); }
        }

        private static int captionPixels(Image frame) {
            Image.Plane plane = frame.getPlanes()[0];
            ByteBuffer pixels = plane.getBuffer();
            int ink = 0;
            for (int y = 0; y < frame.getHeight(); y++) for (int x = 0; x < frame.getWidth(); x++)
                if (pixels.get(y * plane.getRowStride() + x * plane.getPixelStride() + 3) != 0) ink++;
            return ink;
        }

        private static void replaceDisplay(QuestStreamLease.Client client) throws Exception {
            try (ImageReader video = ImageReader.newInstance(320, 180, PixelFormat.RGBA_8888, 4);
                 ImageReader text = ImageReader.newInstance(512, 128, PixelFormat.RGBA_8888, 4);
                 QuestWebFrames frames = new QuestWebFrames(client, text.getSurface())) {
                frames.attach(video.getSurface());
                long until = SystemClock.elapsedRealtime() + 20000;
                int phase = 0;
                boolean frameSeen = false, textSeen = false;
                while (SystemClock.elapsedRealtime() < until) {
                    Bundle state = frames.read();
                    if (state == null) throw new AssertionError("Replacement display closed");
                    boolean caption = phase == 1;
                    double expectedTime = caption ? 1 : 5;
                    try (Image frame = video.acquireLatestImage()) {
                        if (frame != null) {
                            Image.Plane plane = frame.getPlanes()[0];
                            ByteBuffer pixels = plane.getBuffer();
                            int i = plane.getRowStride() * 90 + plane.getPixelStride() * 160;
                            int rgb = Color.rgb(pixels.get(i) & 255, pixels.get(i + 1) & 255, pixels.get(i + 2) & 255);
                            frameSeen |= picture(rgb, caption ? 0 : 1);
                        }
                    }
                    try (Image frame = text.acquireLatestImage()) {
                        if (frame != null) {
                            int ink = captionPixels(frame);
                            textSeen |= caption ? ink > 100 : ink == 0;
                        }
                    }
                    if (state.getBoolean("paused") && state.getBoolean("seekable") && frameSeen && textSeen &&
                            Math.abs(state.getDouble("time") - expectedTime) < 0.05 &&
                            state.getString("caption", "").equals(caption ? "Viewport captions" : "")) {
                        if (phase == 2) {
                            Log.i("MMViewport", "Reattached the same video and verified both endpoints and the separate caption surface");
                            return;
                        }
                        if (phase == 0) {
                            for (int i = 0; i < 80; i++) frames.send(QuestStreamLease.SEEK, 5 + i / 100.0);
                            frames.send(QuestStreamLease.PAUSE, 0);
                            frames.send(QuestStreamLease.SEEK, 1);
                        } else frames.send(QuestStreamLease.SEEK, 5);
                        frameSeen = textSeen = false;
                        phase++;
                    }
                    SystemClock.sleep(32);
                }
                throw new AssertionError("Replacement display failed at " + phase + ", video=" + frameSeen + ", text=" + textSeen);
            }
        }
    }
}
