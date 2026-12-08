package dev.mediamanager.playback;

import android.app.Activity;
import android.content.Intent;
import android.hardware.HardwareBuffer;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.CancellationSignal;
import android.os.ParcelFileDescriptor;
import android.os.SystemClock;
import android.view.KeyEvent;
import android.view.Surface;
import android.view.WindowManager;
import java.io.IOException;
import java.util.concurrent.atomic.AtomicBoolean;
import org.json.JSONException;
import org.json.JSONObject;

/** Owns the OpenXR session, decoder and document grant in the immersive process. */
public final class QuestActivity extends Activity {
    // OpenXR allows only one active session per process; serialize re-entry until prior teardown finishes.
    private static final Object SESSION_LOCK = new Object();
    private final CancellationSignal opening = new CancellationSignal();
    private final AtomicBoolean toggle = new AtomicBoolean();
    private volatile boolean closing, finished;
    private boolean started;
    // The following fields belong to the OpenXR worker until its result reaches the UI thread.
    private long player, lastPoll;
    private int fileDescriptor = -1;
    private double position;
    private boolean paused, ended;
    private String failure;
    private PanoramaRenderer panorama;

    @Override public void onCreate(Bundle state) {
        super.onCreate(state);
        getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
        position = getIntent().getDoubleExtra("position", 0);
        paused = getIntent().getBooleanExtra("paused", false);
        setResult(RESULT_CANCELED, playbackResult());
    }

    @Override public void onResume() {
        super.onResume();
        if (closing) {
            if (finished && !isFinishing()) finish();
            return;
        }
        if (started) return;
        started = true;
        new Thread(this::play, "OpenXR movie").start();
    }

    private void play() {
        Intent request = getIntent();
        Uri uri = request.getData();
        synchronized (SESSION_LOCK) {
            if (!closing) {
                try {
                    if (uri == null || !"content".equals(uri.getScheme())) throw new IOException("Select a local document");
                    try (ParcelFileDescriptor file = getContentResolver().openFileDescriptor(uri, "r", opening)) {
                        if (file == null) throw new IOException("The document provider did not return a file");
                        fileDescriptor = file.getFd();
                        System.loadLibrary("mediamanager_quest");
                        int projection = request.getIntExtra("projection", 0), packing = request.getIntExtra("packing", 0);
                        int[] output = ProjectionMesh.outputSize(request.getIntExtra("width", 0), request.getIntExtra("height", 0), packing, projection);
                        String result = runMovie(output[0], output[1], projection, packing,
                            request.getBooleanExtra("swapEyes", false), request.getFloatExtra("widthMetres", 2.4f),
                            request.getFloatExtra("distanceMetres", 2.0f), request.getFloatExtra("arcDegrees", 70.0f),
                            request.getFloatExtra("convergenceDegrees", 0.0f), request.getFloatExtra("subtitleDistanceMetres", 0.0f),
                            request.getFloatExtra("poseYaw", 0.0f), request.getFloatExtra("posePitch", 0.0f), request.getFloatExtra("poseRoll", 0.0f),
                            request.getFloatExtra("lensDegrees", 180.0f),
                            request.getBooleanExtra("surroundings", false), request.getBooleanExtra("toneMap", false));
                        if (result != null && failure == null) failure = result;
                    } finally { fileDescriptor = -1; }
                } catch (Exception | UnsatisfiedLinkError error) {
                    if (!closing) failure = error.toString();
                }
            }
        }
        finished = true;
        Intent response = playbackResult().putExtra("error", failure);
        runOnUiThread(() -> {
            if (!isDestroyed()) { setResult(RESULT_OK, response); finish(); }
        });
    }

    private Intent playbackResult() {
        Intent request = getIntent();
        return new Intent().setData(request.getData()).putExtra("position", position).putExtra("paused", paused || ended)
            .putExtra("audioTrack", request.getIntExtra("audioTrack", -1))
            .putExtra("flatSubtitleTrack", request.getIntExtra("flatSubtitleTrack", -1));
    }

    // JNI calls these methods on the thread that owns the EGL context and the libmpv handle.
    private boolean startVideo(Surface surface, Surface subtitles, int subtitleWidth, int subtitleHeight) {
        try {
            Intent request = getIntent();
            int projection = request.getIntExtra("projection", 0);
            if (projection >= ProjectionMesh.FISHEYE) {
                panorama = new PanoramaRenderer(getAssets(), surface, request.getIntExtra("width", 0), request.getIntExtra("height", 0),
                    request.getIntExtra("packing", 0), projection, request.getFloatExtra("lensDegrees", 180), request.getIntExtra("cubePadding", 0));
            }
            player = PlaybackSurface.attach(panorama == null ? surface : panorama.input(), subtitles, false);
            if (subtitles != null) PlaybackSurface.spatialSubtitles(player, getIntent().getIntExtra("subtitleTrack", 0), subtitleWidth, subtitleHeight);
            configureVideo(player, request.getIntExtra("width", 0), request.getIntExtra("height", 0),
                request.getBooleanExtra("hevcStereo", false), request.getBooleanExtra("toneMap", false));
            int subtitle = subtitles == null ? request.getIntExtra("flatSubtitleTrack", -1) : request.getIntExtra("subtitleTrack", 0);
            PlaybackSurface.loadTracks(player, "fd://" + fileDescriptor, position, paused, request.getIntExtra("audioTrack", -1), subtitle);
            return true;
        } catch (RuntimeException error) {
            failure = error.toString();
            stopVideo();
            return false;
        }
    }

    static void configureVideo(long player, int width, int height, boolean stereo, boolean toneMap) {
        if (!stereo && !toneMap) {
            PlaybackSurface.videoOutput(player, true);
            return;
        }
        PlaybackSurface.resize(player, width, height);
        if (stereo) PlaybackSurface.hevcStereo(player);
        if (toneMap) PlaybackSurface.headsetToneMap(player);
    }

    private boolean presentPanorama() {
        try { return panorama != null && panorama.present(); }
        catch (RuntimeException error) { failure = error.toString(); return false; }
    }

    private void stopVideo() {
        try {
            if (player != 0) {
                double next = PlaybackSurface.position(player);
                if (next > 0) position = next;
            }
        } catch (RuntimeException error) {
            if (failure == null) failure = error.toString();
        } finally {
            try { if (player != 0) { PlaybackSurface.release(player); player = 0; } }
            finally { if (panorama != null) { panorama.close(); panorama = null; } }
        }
    }

    private boolean shouldExit(boolean controllerToggle) {
        if (closing || failure != null || ended) return true;
        try {
            boolean mediaKey = toggle.getAndSet(false);
            if (controllerToggle || mediaKey) {
                paused = !paused;
                if (player != 0) PlaybackSurface.pause(player, paused);
            }
            long now = SystemClock.uptimeMillis();
            if (player != 0 && now - lastPoll >= 250) {
                JSONObject state = new JSONObject(PlaybackSurface.snapshot(player));
                ended = state.optBoolean("ended");
                lastPoll = now;
            }
        } catch (RuntimeException | JSONException error) { failure = error.toString(); }
        return ended || failure != null;
    }

    @Override public boolean onKeyUp(int keyCode, KeyEvent event) {
        if (keyCode == KeyEvent.KEYCODE_MEDIA_PLAY_PAUSE) {
            toggle.set(true);
            return true;
        }
        if (keyCode == KeyEvent.KEYCODE_BACK) {
            closing = true;
            return true;
        }
        return super.onKeyUp(keyCode, event);
    }

    @Override public void onBackPressed() { closing = true; opening.cancel(); }
    @Override public void onStop() { closing = true; opening.cancel(); super.onStop(); }

    static String computeCapabilities() {
        System.loadLibrary("mediamanager_quest");
        if (Build.VERSION.SDK_INT >= 26) {
            try (HardwareBuffer rgba = HardwareBuffer.create(4, 4, HardwareBuffer.RGBA_8888, 1, HardwareBuffer.USAGE_GPU_SAMPLED_IMAGE)) {
                return inspectSampleBuffer(rgba);
            } catch (IllegalArgumentException | UnsupportedOperationException unavailable) {
                return probeCompute(null, 0, 0) + ", RGBA sampled buffer unavailable";
            }
        }
        return probeCompute(null, 0, 0);
    }

    static String inspectSampleBuffer(HardwareBuffer buffer) {
        if (buffer.getLayers() != 1 || (buffer.getUsage() & HardwareBuffer.USAGE_GPU_SAMPLED_IMAGE) == 0
                || (buffer.getUsage() & HardwareBuffer.USAGE_PROTECTED_CONTENT) != 0)
            throw new IllegalArgumentException("Expected a single sampled image");
        return probeCompute(buffer, buffer.getWidth(), buffer.getHeight());
    }

    private static native String probeCompute(Object buffer, int width, int height);
    private native String runMovie(int width, int height, int projection, int packing, boolean swapEyes,
                                   float widthMetres, float distanceMetres, float arcDegrees, float convergenceDegrees,
                                   float subtitleDistanceMetres, float projectionYaw, float projectionPitch, float projectionRoll, float lensDegrees,
                                   boolean surroundings, boolean toneMap);
}
