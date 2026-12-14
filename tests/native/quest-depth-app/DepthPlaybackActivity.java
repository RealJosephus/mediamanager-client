// SPDX-License-Identifier: GPL-3.0-or-later
package dev.mediamanager.playback;

import android.app.Activity;
import android.content.Intent;
import android.graphics.PixelFormat;
import android.hardware.HardwareBuffer;
import android.media.Image;
import android.media.ImageReader;
import android.media.MediaFormat;
import android.net.Uri;
import android.opengl.EGL14;
import android.opengl.EGLConfig;
import android.opengl.EGLContext;
import android.opengl.EGLDisplay;
import android.opengl.EGLSurface;
import android.os.Bundle;
import android.os.SystemClock;
import android.os.StrictMode;
import android.system.Os;
import android.util.Log;
import android.view.Surface;
import dev.mediamanager.surfacetest.FixtureDocuments;
import java.io.File;
import java.io.FileOutputStream;
import java.nio.ByteBuffer;
import java.nio.charset.StandardCharsets;
import org.json.JSONObject;

/** Exercise the headset's playback path with a readable eye surface in place of the XR compositor. */
public final class DepthPlaybackActivity extends Activity {
    private static final String TAG = "MMDepthPlayback";
    private static final int WIDTH = 512, HEIGHT = 288, PERIOD = 500000;
    private Uri document;
    private QuestStreamLease lease;
    private volatile int clockSamples, outcome = -1;

    @Override public void onCreate(Bundle state) {
        super.onCreate(state);
        new Thread(() -> {
            try {
                runPlayback();
            } catch (Throwable failure) {
                Log.e(TAG, "Failed libmpv stereo playback", failure);
            }
        }, "DepthPlayback").start();
    }

    private static void require(boolean value, String message) {
        if (!value) throw new AssertionError(message);
    }

    private void runPlayback() throws Exception {
        Os.setenv("MEDIAMANAGER_MPV_LOG", new File(getFilesDir(), "mpv.log").getPath(), true);
        System.loadLibrary("mediamanager_quest");
        DepthPluginAssets.Assets assets = getAssets()::open;
        JSONObject descriptor = new JSONObject(new String(DepthPluginAssets.read(assets, "descriptor.json"), StandardCharsets.UTF_8));
        DepthPluginAssets plugin = DepthPluginAssets.resolve(assets, descriptor);
        require(plugin.acceptsSource(WIDTH, HEIGHT, (double)WIDTH / HEIGHT), "Incompatible source aspect ratio");
        if (getIntent().getBooleanExtra("install", false)) {
            File directory = new File(getFilesDir(), "spatial-depth");
            require(!directory.exists(), "A cold installation must start without model files");
            DepthModelFiles files = DepthModelFiles.install(getFilesDir(), assets, plugin, () -> false);
            Log.i(TAG, "Installed published model over HTTPS, graph " + files.graph.length() + " weights " + files.weights.length());
            return;
        }
        // The second process must be able to open the installed model offline.
        StrictMode.ThreadPolicy saved = StrictMode.getThreadPolicy();
        DepthModelFiles files;
        try {
            StrictMode.setThreadPolicy(new StrictMode.ThreadPolicy.Builder().detectNetwork().penaltyDeathOnNetwork().build());
            files = DepthModelFiles.install(getFilesDir(), assets, plugin, () -> false);
        } finally { StrictMode.setThreadPolicy(saved); }
        Log.i(TAG, "Reopened the verified model without network access");
        if (getIntent().hasExtra("soakPort")) {
            runNetworkSession(files, getIntent().getIntExtra("soakPort", 0));
            return;
        }
        long model = QuestDepth.openModel(files.graph.getPath(), files.weights.getPath(), files.input, files.output,
            plugin.width, plugin.height, getAssets(), plugin.preprocess, 1, 2);
        try (FileOutputStream pairs = openFileOutput("eyes.rgba", MODE_PRIVATE);
             FileOutputStream large = openFileOutput("large.rgba", MODE_PRIVATE)) {
            play(model, plugin, pairs, "sequence.mp4", WIDTH, HEIGHT, false, 0, 2, 0);
            play(model, plugin, pairs, "sequence.mp4", WIDTH, HEIGHT, false, 0);
            play(model, plugin, large, "large.mkv", 2 * WIDTH, 2 * HEIGHT, true, 0, 2, 0);
            playContinuously(model, plugin);
        } finally {
            QuestDepth.closeModel(model);
        }
        document = FixtureDocuments.publish(getContentResolver(), new File(getFilesDir(), "continuous.mkv"),
            "Depth session.mkv", "video/x-matroska");
        Intent request = sessionRequest(files).setData(document)
            .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
            .putExtra("audioDelay", 12.5).putExtra("subtitleDelay", -125.0);
        runOnUiThread(() -> startActivityForResult(request, 1));
    }

    private Intent sessionRequest(DepthModelFiles files) {
        Intent request = new Intent(this, DepthSessionActivity.class)
            .putExtra("width", WIDTH).putExtra("height", HEIGHT).putExtra("paused", true)
            .putExtra("audioTrack", 1).putExtra("ownerPid", android.os.Process.myPid());
        QuestActivity.configureDepth(request, files, MediaFormat.COLOR_STANDARD_BT709, MediaFormat.COLOR_RANGE_LIMITED,
            40000, 1.0f);
        return request;
    }

    private void runNetworkSession(DepthModelFiles files, int port) {
        require(port > 0 && port <= 65535, "Invalid local range server");
        Bundle source = new Bundle();
        source.putString("url", "http://127.0.0.1:" + port + "/session.mkv");
        lease = new QuestStreamLease(source, System.currentTimeMillis() + 3600000,
            new QuestStreamLease.Clock(0, 1824, true, false), new QuestStreamLease.Listener() {
                public void sampled(QuestStreamLease active) { clockSamples++; }
                public void finished(QuestStreamLease active, int result) { outcome = result; }
            });
        Intent request = sessionRequest(files).putExtra("soak", true).putExtra("duration", 1824.0);
        lease.attachTo(request);
        runOnUiThread(() -> startActivityForResult(request, 2));
    }

    @Override protected void onActivityResult(int requestCode, int resultCode, Intent result) {
        super.onActivityResult(requestCode, resultCode, result);
        if (requestCode == 2) {
            require(resultCode == RESULT_OK && result != null && result.getData() == null &&
                !result.hasExtra(QuestStreamLease.EXTRA) && !result.hasExtra("url"), "Unexpected network result");
            QuestStreamLease.Clock clock = lease.clock();
            require(!lease.claimed() && outcome == QuestStreamLease.RETURNED && clock.ended && clockSamples >= 1800 &&
                clock.time >= 1823 && clock.time <= 1824.1 && result.getDoubleExtra("position", -1) == clock.time &&
                result.getBooleanExtra("paused", false), "Incomplete network session at " + clock.time + " outcome=" + outcome);
            Log.i(TAG, "Returned long network session at " + clock.time + " samples=" + clockSamples);
            return;
        }
        try {
            require(requestCode == 1 && resultCode == RESULT_OK && result != null && document.equals(result.getData()),
                "Missing immersive activity result");
            require(result.getStringExtra("error") == null, result.getStringExtra("error"));
            require(result.getDoubleExtra("audioDelay", 0) == 12.5 && result.getDoubleExtra("subtitleDelay", 0) == -125,
                "The headset latency must not be added to the offsets returned to the library");
            double position = result.getDoubleExtra("position", -1);
            require(result.getBooleanExtra("paused", false) && position >= 7.5 && position <= 8.1
                && result.getIntExtra("audioTrack", 0) == 1, "Wrong final movie state at " + position);
            Log.i(TAG, "Passed libmpv stereo playback, seek and surface recreation, immersive return at " + position);
        } finally {
            getContentResolver().delete(document, null, null);
        }
    }

    // Keep audio, MediaCodec and the renderer running together. The software GPU
    // is much slower than 25 fps, so stale results must never reach either eye.
    private void playContinuously(long model, DepthPluginAssets plugin) throws Exception {
        final int period = 40000;
        try (Display display = new Display();
             AndroidAudioRoute audioRoute = new AndroidAudioRoute(this);
             FileOutputStream pairs = openFileOutput("continuous.rgba", MODE_PRIVATE);
             ImageReader output = ImageReader.newInstance(2 * WIDTH, HEIGHT, PixelFormat.RGBA_8888, 4,
                 HardwareBuffer.USAGE_GPU_COLOR_OUTPUT | HardwareBuffer.USAGE_CPU_READ_OFTEN)) {
            long renderer = QuestDepth.openRenderer(model, getAssets(), plugin.scene, plugin.normalize, plugin.dibr,
                output.getSurface(), WIDTH, HEIGHT, period, 1.0f, false);
            Surface input = null;
            long player = 0;
            try {
                input = QuestDepth.inputSurface(renderer);
                player = PlaybackSurface.attach(input, null, false);
                audioRoute.apply(player);
                QuestActivity.configureVideo(player, WIDTH, HEIGHT, false, false, false, false, true);
                PlaybackSurface.loadTracksAtDelay(player, new File(getFilesDir(), "continuous.mkv").getPath(),
                    0, true, 1, 0, period);
                observe(player, renderer, output, 0, pairs);
                PlaybackSurface.pause(player, false);
                long deadline = SystemClock.uptimeMillis() + 30000;
                long picture = 0;
                int advancing = 0;
                double earliest = Double.POSITIVE_INFINITY, latest = Double.NEGATIVE_INFINITY;
                while (SystemClock.uptimeMillis() < deadline && picture < 4500000) {
                    require(QuestDepth.present(renderer, true), "Continuous playback lost the movie layer at a cut");
                    try (Image image = output.acquireLatestImage()) {
                        if (image != null) {
                            JSONObject report = new JSONObject(QuestDepth.diagnostics(renderer));
                            long next = report.getLong("picturePtsUs");
                            require(next >= picture, "Presentation clock regressed " + report);
                            if (next > picture) ++advancing;
                            picture = next;
                            if (!report.isNull("depthPtsUs")) {
                                long age = next - report.getLong("depthPtsUs");
                                require(age >= 0 && age <= 2 * period, "Depth outside picture window " + report);
                            }
                            double audio = PlaybackSurface.audioPts(player);
                            if (Double.isFinite(audio)) {
                                earliest = Math.min(earliest, audio);
                                latest = Math.max(latest, audio);
                            }
                        }
                    }
                    SystemClock.sleep(4);
                }
                PlaybackSurface.pause(player, true);
                JSONObject playing = new JSONObject(QuestDepth.diagnostics(renderer));
                Log.i(TAG, "Continuous playback, advancing pictures " + advancing + ", audio " + earliest + " to " + latest + " " + playing);
                require(display.isCurrent() && picture >= 4500000 && advancing >= 25, "Video did not advance " + playing);
                require(latest - earliest >= 3, "Audio did not advance with video " + PlaybackSurface.info(player));
                require(playing.getInt("cuts") >= 2 && playing.getLong("maxDepthAgeUs") <= 2 * period,
                    "Missed scene changes or displayed expired depth " + playing);
                PlaybackSurface.seekTo(player, 0);
                JSONObject restored = observe(player, renderer, output, 0, pairs);
                require(restored.getInt("discontinuities") > playing.getInt("discontinuities")
                    && restored.getInt("submitted") == restored.getInt("completed"), "Incomplete seek " + restored);
                require(restored.getInt("lateResults") > 0 && restored.getInt("monoPairs") > 1,
                    "The running decoder did not overtake inference " + restored);
            } finally {
                if (player != 0) PlaybackSurface.release(player);
                if (input != null) input.release();
                QuestDepth.closeRenderer(renderer);
            }
        }
    }

    private void play(long model, DepthPluginAssets plugin, FileOutputStream pairs, String movie,
                      int width, int height, boolean timedTracks, int... frames) throws Exception {
        try (Display display = new Display();
             AndroidAudioRoute audioRoute = new AndroidAudioRoute(this);
             ImageReader captions = timedTracks ? ImageReader.newInstance(width, height, PixelFormat.RGBA_8888, 4,
                 HardwareBuffer.USAGE_CPU_READ_OFTEN) : null;
             ImageReader output = ImageReader.newInstance(2 * width, height, PixelFormat.RGBA_8888, 4,
                 HardwareBuffer.USAGE_GPU_COLOR_OUTPUT | HardwareBuffer.USAGE_CPU_READ_OFTEN)) {
            long renderer = QuestDepth.openRenderer(model, getAssets(), plugin.scene, plugin.normalize, plugin.dibr,
                output.getSurface(), width, height, PERIOD, 1.0f, false);
            Surface input = null;
            long player = 0;
            try {
                input = QuestDepth.inputSurface(renderer);
                player = PlaybackSurface.attach(input, timedTracks ? captions.getSurface() : null, false);
                audioRoute.apply(player);
                if (timedTracks) PlaybackSurface.spatialSubtitles(player, 1, width, height);
                QuestActivity.configureVideo(player, width, height, false, false, false, false, true);
                PlaybackSurface.loadTracksAtDelay(player, new File(getFilesDir(), movie).getPath(), 0, true,
                    timedTracks ? 1 : -1, timedTracks ? 1 : 0, PERIOD);
                for (int i = 0; i < frames.length; ++i) {
                    int pts = frames[i] * PERIOD;
                    if (i > 0) PlaybackSurface.seekTo(player, pts / 1000000.0);
                    JSONObject report = observe(player, renderer, output, pts, pairs);
                    require(display.isCurrent(), "Renderer did not restore the presentation context");
                    if (i == 2) require(report.getInt("discontinuities") > 0, "Backward seek left stale depth history");
                    if (timedTracks) {
                        JSONObject info = new JSONObject(PlaybackSurface.info(player));
                        require("pcm_s16le".equals(info.optString("audioCodec")) && info.optInt("subtitleTrack") == 1,
                            "Missing timed tracks " + info);
                        require(info.getLong("audioDelayUs") == PERIOD && info.getLong("subtitleDelayUs") == PERIOD,
                            "Incorrect presentation delay " + info);
                        if (i > 0) verifyCaption(captions, pts);
                    }
                }
            } finally {
                if (player != 0) PlaybackSurface.release(player);
                if (input != null) input.release();
                QuestDepth.closeRenderer(renderer);
            }
        }
    }

    // The cue spans 0.2-0.8 seconds. Only the extra half-second makes it visible at t=1.
    // Seeking back must publish a cleared canvas in place of that cue.
    private static void verifyCaption(ImageReader captions, int pts) {
        long deadline = SystemClock.uptimeMillis() + 3000;
        while (SystemClock.uptimeMillis() < deadline) {
            try (Image image = captions.acquireLatestImage()) {
                if (image != null) {
                    Image.Plane plane = image.getPlanes()[0];
                    require(plane.getPixelStride() == 4 && image.getWidth() == captions.getWidth()
                        && image.getHeight() == captions.getHeight(), "Wrong spatial subtitle canvas");
                    ByteBuffer data = plane.getBuffer();
                    int opaque = 0;
                    for (int y = 0; y < image.getHeight(); y++) {
                        for (int x = 0; x < image.getWidth(); x++) {
                            if ((data.get(y * plane.getRowStride() + 4 * x + 3) & 255) > 32) opaque++;
                        }
                    }
                    Log.i(TAG, "Spatial subtitle at " + pts + " us has " + opaque + " visible pixels");
                    require(pts == 1_000_000 ? opaque > 100 : opaque == 0, "Wrong spatial subtitle at " + pts);
                    return;
                }
            }
            SystemClock.sleep(8);
        }
        throw new AssertionError("Missing spatial subtitle update at " + pts);
    }

    private JSONObject observe(long player, long renderer, ImageReader output, int pts, FileOutputStream pairs) throws Exception {
        long deadline = SystemClock.uptimeMillis() + 90000;
        while (SystemClock.uptimeMillis() < deadline) {
            QuestDepth.present(renderer, true);
            try (Image image = output.acquireLatestImage()) {
                if (image != null) {
                    JSONObject report = new JSONObject(QuestDepth.diagnostics(renderer));
                    Log.i(TAG, "Presented " + report);
                    if (report.optLong("picturePtsUs", -1) == pts && report.optLong("depthPtsUs", -1) == pts) {
                        JSONObject status = new JSONObject(PlaybackSurface.snapshot(player));
                        JSONObject info = new JSONObject(PlaybackSurface.info(player));
                        require(status.getBoolean("paused") && status.getBoolean("seekable")
                            && Math.abs(status.getDouble("time") - pts / 1000000.0) < 0.01, "Wrong playback clock " + status);
                        require("mediacodec_embed".equals(info.getString("output"))
                            && "mediacodec".equals(info.getString("hardwareDecoder")), "Wrong decoder path " + info);
                        require(image.getWidth() == output.getWidth() && image.getHeight() == output.getHeight(), "Unexpected eye-pair size");
                        Image.Plane plane = image.getPlanes()[0];
                        require(plane.getPixelStride() == 4, "Unexpected pixel layout");
                        ByteBuffer data = plane.getBuffer();
                        byte[] row = new byte[4 * image.getWidth()];
                        for (int y = 0; y < image.getHeight(); ++y) {
                            data.position(y * plane.getRowStride());
                            data.get(row);
                            pairs.write(row);
                        }
                        return report;
                    }
                }
            }
            SystemClock.sleep(8);
        }
        throw new AssertionError("Timeout at " + pts + ": " + QuestDepth.diagnostics(renderer)
            + " " + PlaybackSurface.snapshot(player) + " " + PlaybackSurface.info(player));
    }

    static final class Display implements AutoCloseable {
        final EGLDisplay display = EGL14.eglGetDisplay(EGL14.EGL_DEFAULT_DISPLAY);
        final EGLContext context;
        final EGLSurface surface;

        Display() {
            require(EGL14.eglInitialize(display, null, 0, null, 0), "Cannot initialize EGL");
            int[] attributes = {EGL14.EGL_RENDERABLE_TYPE, 0x40, // EGL_OPENGL_ES3_BIT_KHR
                EGL14.EGL_SURFACE_TYPE, EGL14.EGL_WINDOW_BIT | EGL14.EGL_PBUFFER_BIT,
                EGL14.EGL_RED_SIZE, 8, EGL14.EGL_GREEN_SIZE, 8, EGL14.EGL_BLUE_SIZE, 8, EGL14.EGL_ALPHA_SIZE, 8, EGL14.EGL_NONE};
            EGLConfig[] configs = new EGLConfig[1];
            int[] count = new int[1];
            require(EGL14.eglChooseConfig(display, attributes, 0, configs, 0, 1, count, 0) && count[0] == 1, "Missing EGL configuration");
            context = EGL14.eglCreateContext(display, configs[0], EGL14.EGL_NO_CONTEXT,
                new int[]{EGL14.EGL_CONTEXT_CLIENT_VERSION, 3, EGL14.EGL_NONE}, 0);
            surface = EGL14.eglCreatePbufferSurface(display, configs[0],
                new int[]{EGL14.EGL_WIDTH, 8, EGL14.EGL_HEIGHT, 8, EGL14.EGL_NONE}, 0);
            require(EGL14.eglMakeCurrent(display, surface, surface, context), "Cannot bind presentation context");
        }

        boolean isCurrent() {
            return context.equals(EGL14.eglGetCurrentContext()) && surface.equals(EGL14.eglGetCurrentSurface(EGL14.EGL_DRAW));
        }

        @Override public void close() {
            EGL14.eglMakeCurrent(display, EGL14.EGL_NO_SURFACE, EGL14.EGL_NO_SURFACE, EGL14.EGL_NO_CONTEXT);
            EGL14.eglDestroySurface(display, surface);
            EGL14.eglDestroyContext(display, context);
            EGL14.eglTerminate(display);
        }
    }
}
