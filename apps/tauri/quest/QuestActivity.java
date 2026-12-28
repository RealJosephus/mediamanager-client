package dev.mediamanager.playback;

import android.app.Activity;
import android.content.Intent;
import android.hardware.HardwareBuffer;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.CancellationSignal;
import android.os.ParcelFileDescriptor;
import android.os.RemoteException;
import android.os.PowerManager;
import android.os.SystemClock;
import android.view.KeyEvent;
import android.view.Surface;
import android.view.WindowManager;
import android.util.Log;
import java.io.IOException;
import java.util.concurrent.atomic.AtomicBoolean;
import org.json.JSONException;
import org.json.JSONObject;

/** Owns the OpenXR session, decoder and document grant in the immersive process. */
public class QuestActivity extends Activity {
    // OpenXR allows only one active session per process; serialize re-entry until prior teardown finishes.
    private static final Object SESSION_LOCK = new Object();
    private final CancellationSignal opening = new CancellationSignal();
    private final AtomicBoolean toggle = new AtomicBoolean();
    private final AtomicBoolean dismissMenu = new AtomicBoolean();
    private volatile boolean menuOpen;
    private QuestControls controls;
    private boolean seekable;
    private volatile boolean closing, finished;
    private boolean started;
    // The following fields belong to the OpenXR worker until its result reaches the UI thread.
    private long player, lastPoll;
    private int fileDescriptor = -1;
    private double position, duration;
    private QuestStreamLease.Client remote;
    private Bundle stream;
    private QuestWebFrames web;
    private double webSeek = Double.NaN;
    private QuestTracks tracks;
    private boolean restoredTracks;
    private int failureOutcome = QuestStreamLease.VIEW_FAILED;
    private boolean paused, ended, pendingSeek;
    private String failure;
    private PanoramaRenderer panorama;
    private long depthModel, depthRenderer;
    private Surface depthSurface;
    private AndroidAudioRoute audioRoute;
    private long depthEndTime;
    private long depthSessionNs;

    @Override public void onCreate(Bundle state) {
        super.onCreate(state);
        getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
        position = getIntent().getDoubleExtra("position", 0);
        paused = getIntent().getBooleanExtra("paused", false);
        duration = getIntent().getDoubleExtra("duration", 0);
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
        if (request.hasExtra(QuestStreamLease.EXTRA)) {
            // A bare Binder does not stop Android freezing a background process. Keep the
            // binding until the decoder has released its surfaces and returned its clock.
            try (QuestStreamService.Connection binding = new QuestStreamService.Connection(this)) {
                remote = binding.connect(request.getStringExtra(QuestStreamLease.EXTRA), () -> { closing = true; opening.cancel(); });
                playSession(request);
            } catch (IOException | RuntimeException error) {
                failure = "Cannot connect to the playback session";
                Log.w("MMOpenXR", "Could not complete the library handoff");
            } finally {
                remote = null;
                stream = null;
                // Decoder exceptions may contain signed addresses. Only a
                // fixed, local error can leave the viewport process.
                failure = request.getBooleanExtra("webViewport", false) && failure != null ? "Web display unavailable" : null;
            }
        } else playSession(request);
        finished = true;
        Intent response = playbackResult().putExtra("error", failure);
        runOnUiThread(() -> {
            if (!isDestroyed()) { setResult(RESULT_OK, response); finish(); }
        });
    }

    private void playSession(Intent request) {
        Uri uri = request.getData();
        synchronized (SESSION_LOCK) {
            if (!closing || remote != null) {
                try {
                    if (remote != null) {
                        stream = remote.open();
                        if (stream == null || closing) throw new IOException("The playback session has ended");
                    } else if (uri == null || !"content".equals(uri.getScheme())) throw new IOException("Select a local document");
                    try (ParcelFileDescriptor file = stream == null ? getContentResolver().openFileDescriptor(uri, "r", opening) : null) {
                        if (stream == null && file == null) throw new IOException("The document provider did not return a file");
                        if (file != null) fileDescriptor = file.getFd();
                        System.loadLibrary("mediamanager_quest");
                        int projection = request.getIntExtra("projection", 0), packing = request.getIntExtra("packing", 0);
                        int[] output = ProjectionMesh.outputSize(request.getIntExtra("width", 0), request.getIntExtra("height", 0), packing, projection);
                        if (request.hasExtra("depthGraph")) {
                            if (packing != 0 || projection > 1 || request.getBooleanExtra("toneMap", false))
                                throw new IOException("Depth playback requires a flat or curved SDR mono movie");
                            output[0] = Math.multiplyExact(output[0], 2);
                            packing = 1; // Two full-resolution eye rectangles on the Android surface swapchain.
                            depthModel = QuestDepth.openModel(request.getStringExtra("depthGraph"), request.getStringExtra("depthWeights"),
                                request.getStringExtra("depthInput"), request.getStringExtra("depthOutput"),
                                request.getIntExtra("depthWidth", 0), request.getIntExtra("depthHeight", 0),
                                getAssets(), request.getStringExtra("depthPreprocess"),
                                request.getIntExtra("depthStandard", 0), request.getIntExtra("depthRange", 0));
                        }
                        tracks = new QuestTracks(request.getIntExtra("audioTrack", -1), request.getIntExtra("subtitleTrack", 0),
                            request.getIntExtra("secondarySubtitleTrack", 0), request.getBundleExtra("subtitleState"), userDelayMs("subtitleDelay"),
                            stream != null && stream.containsKey("subtitleSource") ?
                                (p, r, secondary) -> attachSidecar(p, r, "subtitleSource", secondary) : null,
                            stream != null && stream.containsKey("secondarySubtitleSource") ?
                                (p, r, secondary) -> attachSidecar(p, r, "secondarySubtitleSource", secondary) : null);
                        String result = closing ? null : runMovie(output[0], output[1], request.getFloatExtra("pixelAspect", 1f),
                            projection, packing,
                            request.getBooleanExtra("swapEyes", false), request.getFloatExtra("widthMetres", 2.4f),
                            request.getFloatExtra("distanceMetres", 2.0f), request.getFloatExtra("arcDegrees", 70.0f),
                            request.getFloatExtra("convergenceDegrees", 0.0f), request.getFloatExtra("subtitleDistanceMetres", 0.0f),
                            request.getFloatExtra("poseYaw", 0.0f), request.getFloatExtra("posePitch", 0.0f), request.getFloatExtra("poseRoll", 0.0f),
                            request.getFloatExtra("lensDegrees", 180.0f),
                            request.getBooleanExtra("surroundings", false), request.getBooleanExtra("toneMap", false), depthModel != 0,
                            depthModel != 0 && Log.isLoggable("MMDepthSoak", Log.DEBUG));
                        if (result != null && failure == null) failure = result;
                    } finally {
                        if (depthModel != 0) { QuestDepth.closeModel(depthModel); depthModel = 0; }
                        fileDescriptor = -1;
                    }
                } catch (Exception | UnsatisfiedLinkError error) {
                    if (!closing) failure = error.toString();
                }
            }
        }
        if (remote != null && stream != null) {
            int outcome = failure == null ? QuestStreamLease.RETURNED : failureOutcome;
            try { remote.finishMovie(position, duration, paused, ended, outcome, tracks == null ? null : tracks.save()); }
            catch (RemoteException ignored) { /* The owning process has already ended. */ }
        }
    }

    private Intent playbackResult() {
        Intent request = getIntent();
        // A network grant can only return controls through its private Binder.
        // The panel keeps its original flat ids until it rebinds that grant.
        Bundle current = request.hasExtra(QuestStreamLease.EXTRA) || tracks == null ? null : tracks.save();
        return new Intent().setData(request.getData()).putExtra("position", position).putExtra("paused", paused || ended)
            .putExtra("audioTrack", request.getIntExtra("audioTrack", -1))
            .putExtra("playbackLevels", request.getBundleExtra("playbackLevels"))
            .putExtra("audioDelay", request.getDoubleExtra("audioDelay", 0))
            .putExtra("subtitleState", current == null ? request.getBundleExtra("subtitleState") : current)
            .putExtra("subtitleDelay", current == null ? request.getDoubleExtra("subtitleDelay", 0) : current.getDouble("primaryDelay"))
            .putExtra("flatSubtitleTrack", current == null ? request.getIntExtra("flatSubtitleTrack", -1) : current.getInt("primary"));
    }

    private double userDelayMs(String key) {
        return stream == null ? getIntent().getDoubleExtra(key, 0) : stream.getDouble(key);
    }

    // JNI calls these methods on the thread that owns the EGL context and the libmpv handle.
    final void prepareControls(boolean sharedCaptions) {
        controls = new QuestControls(sharedCaptions, getIntent().getStringExtra("controlLabels"), tracks);
        dismissMenu.set(false);
        menuOpen = false;
        seekable = false;
    }

    final int drawControls(Surface panel, float x, float y, int flags) {
        if (dismissMenu.getAndSet(false)) flags |= QuestControls.BACK;
        int result = controls.frame(panel, x, y, flags, player, position, duration, paused, seekable);
        menuOpen = (result & QuestControls.SUBMENU) != 0;
        if ((result & QuestControls.TOGGLE) != 0) toggle.set(true);
        if ((result & QuestControls.EXIT) != 0) closing = true;
        double target = controls.takeSeek();
        if (Double.isFinite(target)) {
            position = target;
            if (web != null) webSeek = target;
            else pendingSeek = true;
        }
        return result | (tracks != null && tracks.bar() ? 128 : 0);
    }

    final boolean startVideo(Surface surface, Surface subtitles, int subtitleWidth, int subtitleHeight) {
        try {
            Intent request = getIntent();
            int projection = request.getIntExtra("projection", 0);
            boolean viewport = stream != null && stream.getBoolean("viewport");
            Surface input = surface;
            if (depthModel != 0) {
                depthRenderer = QuestDepth.openRenderer(depthModel, getAssets(), request.getStringExtra("depthScene"),
                    request.getStringExtra("depthNormalize"), request.getStringExtra("depthDibr"), surface, request.getIntExtra("width", 0),
                    request.getIntExtra("height", 0), request.getIntExtra("depthPeriodUs", 0), request.getFloatExtra("depthStrength", 0), viewport);
                depthSurface = QuestDepth.inputSurface(depthRenderer);
                if (depthSurface == null) throw new IllegalStateException("The depth decoder surface is unavailable");
                input = depthSurface;
                depthEndTime = 0;
                depthSessionNs = SystemClock.elapsedRealtimeNanos();
            } else if (projection >= ProjectionMesh.FISHEYE) {
                panorama = new PanoramaRenderer(getAssets(), surface, request.getIntExtra("width", 0), request.getIntExtra("height", 0),
                    request.getIntExtra("packing", 0), projection, request.getFloatExtra("lensDegrees", 180), request.getIntExtra("cubePadding", 0),
                    request.getStringExtra("lensModel"));
                input = panorama.input();
            }
            if (controls != null && subtitles == null && subtitleWidth > 0) {
                subtitles = controls.captureCaptions(subtitleWidth, subtitleHeight);
            }
            if (viewport) {
                web = new QuestWebFrames(remote, subtitles);
                web.attach(input);
                lastPoll = 0;
                return true;
            }
            player = PlaybackSurface.attach(input, subtitles, false);
            audioRoute = new AndroidAudioRoute(this);
            audioRoute.apply(player);
            int subtitle = tracks.beginDecoder(subtitles != null);
            if (subtitles != null) PlaybackSurface.spatialSubtitles(player, subtitle, subtitleWidth, subtitleHeight);
            configureVideo(player, request.getIntExtra("width", 0), request.getIntExtra("height", 0),
                request.getBooleanExtra("hevcStereo", false), request.getBooleanExtra("mvcStereo", false),
                request.getBooleanExtra("toneMap", false), request.getBooleanExtra("dolbyVision", false),
                depthModel != 0 || request.getBooleanExtra("directVideo", false));
            if (stream != null) {
                if (!remote.sample(position, duration, paused, false)) throw new IllegalStateException("Playback authorization ended");
                remote.updateSource(stream);
                // A rejected stream or trust setup must never be reopened on the flat surface.
                failureOutcome = QuestStreamLease.STREAM_FAILED;
                PlaybackSurface.setCertificateAuthorities(player, PlaybackTrust.systemRoots(this));
            }
            loadMovie(subtitle);
            failureOutcome = QuestStreamLease.VIEW_FAILED;
            return true;
        } catch (RuntimeException | RemoteException error) {
            if (failureOutcome == QuestStreamLease.STREAM_FAILED) failureOutcome = QuestStreamLease.streamFailure(error);
            failure = error.toString();
            stopVideo();
            return false;
        }
    }

    private void loadMovie(int subtitle) {
        Intent request = getIntent();
        String source = stream == null ? "fd://" + fileDescriptor : stream.getString("url");
        // Apply the user's offsets and the extra video latency together, including on the paused first picture.
        Bundle levels = request.getBundleExtra("playbackLevels");
        if (levels == null) levels = Bundle.EMPTY;
        PlaybackSurface.loadSource(player, source, position, paused, tracks.audio(),
            subtitle, depthModel != 0 ? request.getIntExtra("depthPeriodUs", 0) : 0,
            userDelayMs("audioDelay"), tracks.state().primaryDelay, false,
            stream == null ? "" : stream.getString("mediaReferrer", ""),
            stream == null ? "" : stream.getString("sourcePluginId", ""),
            stream == null ? "" : stream.getString("localRecovery", ""),
            levels.getDouble("rate", 1), levels.getDouble("volume", 100), levels.getBoolean("muted"));
        restoredTracks = false;
        seekable = false;
        menuOpen = false;
        if (controls != null) controls.clearTracks();
    }

    static boolean canUseDirectVideo(JSONObject stats) {
        // mediacodec_embed can only present opaque MediaCodec buffers. A decoder
        // that already fell back to software in the panel needs gpu-next in XR too.
        String decoder = stats.optString("hardwareDecoder");
        return "mediacodec".equals(decoder) || "mediacodec-copy".equals(decoder);
    }

    static void configureVideo(long player, int width, int height, boolean hevc, boolean mvc, boolean toneMap,
                               boolean dolbyVision, boolean direct) {
        if (direct && !hevc && !mvc && !toneMap && !dolbyVision) {
            PlaybackSurface.videoOutput(player, true);
            return;
        }
        PlaybackSurface.headsetSurface(player, width, height);
        if (hevc) PlaybackSurface.hevcStereo(player);
        if (mvc) PlaybackSurface.mvcStereo(player);
        if (toneMap || dolbyVision) PlaybackSurface.headsetToneMap(player, dolbyVision);
    }

    static void configureDepth(Intent request, DepthModelFiles files, int standard, int range, int periodUs, float strength) {
        DepthPluginAssets plugin = files.plugin;
        request.putExtra("depthPlugin", plugin.id)
            .putExtra("depthGraph", files.graph.getAbsolutePath()).putExtra("depthWeights", files.weights.getAbsolutePath())
            .putExtra("depthWidth", plugin.width).putExtra("depthHeight", plugin.height)
            .putExtra("depthPreprocess", plugin.preprocess).putExtra("depthScene", plugin.scene)
            .putExtra("depthNormalize", plugin.normalize).putExtra("depthDibr", plugin.dibr)
            .putExtra("depthStandard", standard).putExtra("depthRange", range)
            .putExtra("depthInput", files.input).putExtra("depthOutput", files.output)
            .putExtra("depthPeriodUs", periodUs).putExtra("depthStrength", strength);
    }

    final boolean presentVideo(boolean depthActive) {
        try { return depthRenderer != 0 ? QuestDepth.present(depthRenderer, depthActive) : panorama != null && panorama.present(); }
        catch (RuntimeException error) { failure = error.toString(); return false; }
    }

    // Called after xrEndFrame while the opt-in device recorder is attached. No paths or media titles are logged.
    final void recordDepth(long xrFrames, long interruptions) {
        if (depthRenderer == 0 || player == 0) return;
        try {
            long start = System.nanoTime();
            double audio = PlaybackSurface.audioPts(player); // mpv's playback clock accounts for the audio driver's latency.
            long end = System.nanoTime();
            JSONObject row = new JSONObject(QuestDepth.diagnostics(depthRenderer));
            JSONObject info = new JSONObject(PlaybackSurface.info(player));
            PowerManager power = (PowerManager)getSystemService(POWER_SERVICE);
            row.put("sessionNs", depthSessionNs).put("uptimeNs", SystemClock.elapsedRealtimeNanos())
                .put("audioSampleNs", start + (end - start) / 2).put("audioSampleSpanNs", end - start)
                .put("audioPtsUs", Double.isFinite(audio) ? (Object)Math.round(audio * 1000000) : JSONObject.NULL)
                .put("plugin", getIntent().getStringExtra("depthPlugin")).put("xrFrames", xrFrames)
                .put("interruptions", interruptions).put("paused", paused)
                .put("sourceWidth", getIntent().getIntExtra("width", 0)).put("sourceHeight", getIntent().getIntExtra("height", 0))
                .put("modelWidth", getIntent().getIntExtra("depthWidth", 0)).put("modelHeight", getIntent().getIntExtra("depthHeight", 0))
                .put("hardwareDecoder", info.optString("hardwareDecoder", ""))
                .put("audioDelayUs", info.getLong("audioDelayUs")).put("subtitleDelayUs", info.getLong("subtitleDelayUs"))
                .put("userAudioDelayUs", Math.round(userDelayMs("audioDelay") * 1000))
                .put("userSubtitleDelayUs", Math.round(userDelayMs("subtitleDelay") * 1000))
                .put("thermalStatus", Build.VERSION.SDK_INT >= 29 ? power.getCurrentThermalStatus() : JSONObject.NULL);
            Log.d("MMDepthSoak", row.toString());
        } catch (RuntimeException | JSONException error) { Log.w("MMDepthSoak", "Cannot read depth diagnostics", error); }
    }

    final void stopVideo() {
        try {
            if (web != null) { web.close(); web = null; webSeek = Double.NaN; }
            // A just-issued seek can still expose the previous picture until
            // the decoder restarts. Keep the requested position across that gap.
            if (player != 0 && !pendingSeek) position = PlaybackSurface.resumePosition(player, position);
        } catch (RuntimeException error) {
            if (failure == null) failure = error.toString();
        } finally {
            if (audioRoute != null) { audioRoute.close(); audioRoute = null; }
            try { if (player != 0) { PlaybackSurface.release(player); player = 0; } }
            finally {
                if (controls != null) { controls.close(); controls = null; }
                menuOpen = false;
                if (depthSurface != null) { depthSurface.release(); depthSurface = null; }
                if (depthRenderer != 0) { QuestDepth.closeRenderer(depthRenderer); depthRenderer = 0; }
                if (panorama != null) { panorama.close(); panorama = null; }
            }
        }
    }

    final boolean shouldExit(boolean controllerToggle) {
        if (closing || failure != null || ended) return true;
        try {
            boolean mediaKey = toggle.getAndSet(false);
            if (web != null) {
                long now = SystemClock.uptimeMillis();
                if (controllerToggle || mediaKey || Double.isFinite(webSeek) || now - lastPoll >= 33) {
                    if (controllerToggle || mediaKey) web.send(paused ? QuestStreamLease.PLAY : QuestStreamLease.PAUSE, 0);
                    if (Double.isFinite(webSeek)) { web.send(QuestStreamLease.SEEK, webSeek); webSeek = Double.NaN; }
                    Bundle state = web.read();
                    if (state == null) { failure = "Web display closed"; return true; }
                    if (state.containsKey("time")) {
                        position = state.getDouble("time");
                        duration = state.getDouble("duration");
                        paused = state.getBoolean("paused");
                        ended = state.getBoolean("ended");
                        seekable = state.getBoolean("seekable");
                    }
                    lastPoll = now;
                }
                return closing || ended;
            }
            if (controllerToggle || mediaKey) {
                paused = !paused;
                if (player != 0) PlaybackSurface.pause(player, paused);
            }
            long now = SystemClock.uptimeMillis();
            int subtitleRows = 0;
            if (player != 0 && now - lastPoll >= 250) {
                audioRoute.apply(player);
                JSONObject state = new JSONObject(PlaybackSurface.snapshot(player));
                if (state.optLong("trackRevision") > 0) {
                    subtitleRows = state.optInt("subtitleRows");
                    boolean buffering = state.optBoolean("buffering");
                    if (!buffering && !state.isNull("time")) {
                        position = state.getDouble("time");
                        pendingSeek = false;
                    }
                    double length = state.optDouble("duration");
                    if (Double.isFinite(length) && length > 0) duration = length;
                    paused = state.optBoolean("paused", paused);
                    seekable = duration > 0 && Double.isFinite(duration) && state.optBoolean("seekable");
                    if (!restoredTracks && !buffering) {
                        tracks.restore(player, state.getLong("trackRevision"));
                        String fonts = stream == null ? null : stream.getString("fontLease");
                        if (fonts != null) PlaybackSurface.useFonts(player, state.getLong("trackRevision"),
                            getCacheDir().getAbsolutePath(), fonts);
                        restoredTracks = true;
                    }
                    if (controls != null && !buffering) {
                        controls.tracks(player, state.getLong("trackRevision"));
                        controls.collision(state.optBoolean("subtitleCollision"));
                    }
                }
                ended = state.optBoolean("ended");
                if (ended && depthRenderer != 0 && depthEndTime == 0) {
                    depthEndTime = now + (getIntent().getIntExtra("depthPeriodUs", 0) + 999) / 1000;
                    ended = false;
                }
            }
            if (now - lastPoll >= 250) {
                lastPoll = now;
                if (stream != null) {
                    if (!remote.sample(position, duration, paused, ended, subtitleRows)) closing = true;
                    else if (remote.updateSource(stream) && player != 0 && !closing && !ended && depthEndTime == 0) {
                        // Keep the OpenXR session, tracked screen, swapchains and selected tracks.
                        // The renderer owns the only decoder and reopens it at this sample's clock.
                        loadMovie(tracks.beginSource());
                    }
                }
            }
        } catch (RuntimeException | RemoteException | JSONException error) {
            failureOutcome = QuestStreamLease.streamFailure(error);
            failure = error.toString();
        }
        if (depthEndTime != 0) ended = SystemClock.uptimeMillis() >= depthEndTime;
        return closing || ended || failure != null;
    }

    private int attachSidecar(long decoder, long revision, String key, boolean secondary) {
        int id = SubtitleState.attach(decoder, revision, stream.getString(key), secondary);
        // External tracks attach after the first frame. Re-render that frame with
        // the selected cue even if the viewer stays paused in headset view.
        if (paused && seekable) PlaybackSurface.seekTo(decoder, position);
        return id;
    }

    @Override public boolean onKeyUp(int keyCode, KeyEvent event) {
        if (keyCode == KeyEvent.KEYCODE_MEDIA_PLAY_PAUSE) {
            toggle.set(true);
            return true;
        }
        if (keyCode == KeyEvent.KEYCODE_BACK) {
            onBackPressed();
            return true;
        }
        return super.onKeyUp(keyCode, event);
    }

    @Override public void onBackPressed() {
        if (menuOpen) { dismissMenu.set(true); return; }
        closing = true;
        opening.cancel();
    }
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
    static boolean supportsDepth() {
        if (Build.VERSION.SDK_INT < 26 || !android.os.Process.is64Bit() ||
                Build.SUPPORTED_64_BIT_ABIS.length == 0 || !"arm64-v8a".equals(Build.SUPPORTED_64_BIT_ABIS[0])) return false;
        System.loadLibrary("mediamanager_quest");
        return probeDepth();
    }
    private static native boolean probeDepth();
    native String runMovie(int width, int height, float pixelAspect, int projection, int packing, boolean swapEyes,
                                   float widthMetres, float distanceMetres, float arcDegrees, float convergenceDegrees,
                                   float subtitleDistanceMetres, float projectionYaw, float projectionPitch, float projectionRoll, float lensDegrees,
                                   boolean surroundings, boolean toneMap, boolean depth, boolean traceDepth);
}
