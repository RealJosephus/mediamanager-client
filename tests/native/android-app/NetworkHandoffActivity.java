package dev.mediamanager.playback;

import android.app.Activity;
import android.content.Intent;
import android.graphics.Color;
import android.graphics.PixelFormat;
import android.hardware.HardwareBuffer;
import android.media.Image;
import android.media.ImageReader;
import android.os.Bundle;
import android.os.Process;
import android.os.SystemClock;
import android.util.Log;

/** Keep the media grant in the library process while the immersive process owns playback. */
public final class NetworkHandoffActivity extends Activity implements QuestStreamLease.Listener {
    private static final String TAG = "MMQuestStream";
    private static final int NO_RUNTIME = 1, PLAY = 2, DENIED = 3, SPATIAL = 4, REOPEN = 5, REWIND = 6, TRACKS = 7, RENEW = 8;
    private static final int EIGHT_K = 9;
    private volatile long renewBefore;
    private volatile long renewedUntil;
    private volatile String renewalBase;
    private QuestStreamLease current;
    private long opened;
    private volatile int outcome, samples;
    private volatile boolean playing, revoked, reopening;

    @Override public void onCreate(Bundle state) {
        super.onCreate(state);
        launch(getIntent().hasExtra("eightK") ? EIGHT_K : NO_RUNTIME);
    }

    private void launch(int test) {
        int port = getIntent().getIntExtra("port", 0);
        if (port <= 0 || port > 65535) throw new AssertionError("Missing range server");
        String base = "http://127.0.0.1:" + port;
        Bundle stream = new Bundle();
        String path = test == EIGHT_K ? "/movie.mp4" : test == TRACKS ? "/tracks.mkv" : "/movie.ssif";
        stream.putString("url", base + path + "?grant=" + test);
        if (test == EIGHT_K) stream.putString("sourcePluginId", "source-mediamanager");
        if (test == REOPEN) stream.putString("mediaReferrer", "https://media.example");
        if (test == PLAY || test == REOPEN || test == REWIND || test == RENEW) stream.putString("sourcePluginId", "source-emby");
        if (test == SPATIAL) stream.putString("sourcePluginId", "source-jellyfin");
        // Even a grant containing a sidecar must not open it if the viewer
        // turned headset subtitles off while preserving the panel selection.
        if (test != EIGHT_K) stream.putString("subtitleSource", "{\"url\":\"" + base + "/subtitle.srt?grant=" + test + "\"}");
        reopening = test == REOPEN;
        stream.putDouble("subtitleDelay", test == SPATIAL || reopening || test == RENEW ? 375 : 125);
        outcome = -1;
        samples = 0;
        playing = revoked = false;
        double position = test == REWIND ? 2.5 : test == TRACKS ? 3.0 : 0.5;
        double duration = test == TRACKS ? 60 : 4;
        if (test == EIGHT_K) { position = 0; duration = 3.0 / 60; }
        long deadline = System.currentTimeMillis() + (test == EIGHT_K ? 180000 : 60000);
        renewBefore = test == RENEW ? deadline : 0;
        renewedUntil = 0;
        renewalBase = base;
        current = new QuestStreamLease(stream, deadline,
            new QuestStreamLease.Clock(position, duration, true, false), this);
        opened = SystemClock.elapsedRealtime();
        Intent request = new Intent(this, test == NO_RUNTIME ? QuestActivity.class : Receiver.class)
            .putExtra("position", position).putExtra("duration", duration).putExtra("paused", true)
            .putExtra("rewind", test == REWIND)
            .putExtra("flatSubtitleTrack", 3)
            .putExtra("width", 256).putExtra("height", 72).putExtra("packing", 1)
            .putExtra("mvcStereo", true).putExtra("owner", Process.myPid());
        current.attachTo(request);
        if (request.getStringExtra(QuestStreamLease.EXTRA) == null || request.hasExtra("url") || request.hasExtra("mediaReferrer") || request.hasExtra("subtitleSource"))
            throw new AssertionError("Only a one-time service key may cross the activity boundary");
        if (test == SPATIAL || reopening || test == RENEW) request.putExtra("subtitleTrack", 1).putExtra("subtitleDistanceMetres", 2f)
            .putExtra("reopen", reopening).putExtra("renew", test == RENEW);
        if (test == TRACKS) request.putExtra("audioTrack", 1).putExtra("subtitleTrack", 2)
            .putExtra("subtitleDistanceMetres", 2f).putExtra("height", 144).putExtra("packing", 0)
            .putExtra("mvcStereo", false).putExtra("tracks", true);
        if (test == EIGHT_K) request.putExtra("width", 8192).putExtra("height", 4096)
            .putExtra("mvcStereo", false).putExtra("projection", 2).putExtra("eightK", true);
        startActivityForResult(request, test);
    }

    @Override public void sampled(QuestStreamLease lease) {
        QuestStreamLease.Clock clock = lease.clock();
        samples++;
        if (!clock.paused) playing = true;
        if (playing && renewBefore != 0) {
            if (!lease.renew(renewBefore, renewBefore + 60000, renewalBase + "/movie.ssif?grant=8&renewed",
                    "{\"url\":\"" + renewalBase + "/subtitle.srt?grant=8&renewed\"}"))
                throw new AssertionError("Could not rotate the bound source");
            if (lease.decoderDeadline() != renewBefore) throw new AssertionError("Extended before Binder delivery");
            renewedUntil = renewBefore + 60000;
            renewBefore = 0;
        }
        if (playing && clock.paused && clock.time >= 1.9 && !clock.ended && !revoked && !reopening) {
            revoked = true;
            runOnUiThread(lease::revoke);
        }
    }

    @Override public void finished(QuestStreamLease lease, int result) {
        if (lease != current || outcome != -1) throw new AssertionError("Unexpected decoder release");
        outcome = result;
    }

    @Override protected void onActivityResult(int test, int result, Intent data) {
        super.onActivityResult(test, result, data);
        if (result != RESULT_OK || data == null || data.getData() != null || data.getStringExtra("error") != null ||
                data.getIntExtra("flatSubtitleTrack", -1) != 3 ||
                data.hasExtra(QuestStreamLease.EXTRA) || data.hasExtra("url") || data.hasExtra("mediaReferrer") || data.hasExtra("subtitleSource") || current.claimed())
            throw new AssertionError("Invalid decoder handoff");
        QuestStreamLease.Clock clock = current.clock();
        Log.i(TAG, "Case " + test + " outcome=" + outcome + " samples=" + samples + " time=" + clock.time + " paused=" + clock.paused);
        if (data.getDoubleExtra("position", -1) != clock.time || data.getBooleanExtra("paused", false) != (clock.paused || clock.ended))
            throw new AssertionError("Activity and Binder clocks diverged");
        if (test == EIGHT_K) {
            if (outcome != QuestStreamLease.RETURNED || playing || revoked || !clock.paused || clock.ended ||
                    clock.time != 0 || Math.abs(clock.duration - 0.05) > 0.001 || samples < 5)
                throw new AssertionError("Lost the first 8K frame or the remote pause on return");
            Log.i(TAG, "Returned the paused 8K movie");
            finish();
        } else if (test == NO_RUNTIME) {
            if (outcome != QuestStreamLease.VIEW_FAILED || clock.time != 0.5 || !clock.paused || samples != 0)
                throw new AssertionError("Unavailable OpenXR runtime consumed a stream grant");
            launch(PLAY);
        } else if (test == PLAY || test == SPATIAL) {
            long elapsed = SystemClock.elapsedRealtime() - opened;
            if (test == PLAY && (elapsed < 13000 || samples < 40))
                throw new AssertionError("Lost clock callbacks while the library was in the background");
            Log.i(TAG, "Bound owner pid=" + Process.myPid() + " elapsedMs=" + elapsed + " samples=" + samples);
            if (outcome != QuestStreamLease.RETURNED || !playing || !revoked || !clock.paused || clock.ended ||
                    clock.time < 1.9 || clock.time >= 4 || samples < 3)
                throw new AssertionError("Did not return the paused remote decoder after revocation");
            launch(test == PLAY ? SPATIAL : REOPEN);
        } else if (test == REOPEN) {
            if (outcome != QuestStreamLease.RETURNED || !playing || revoked || !clock.paused || clock.ended ||
                    clock.time < 1.9 || clock.time > 2.75 || samples < 4)
                throw new AssertionError("Reattaching the decoder changed the paused network clock");
            launch(REWIND);
        } else if (test == REWIND) {
            if (outcome != QuestStreamLease.RETURNED || playing || revoked || !clock.paused || clock.ended ||
                    clock.time != 0 || samples < 4)
                throw new AssertionError("Lost a paused seek to the first picture during surface replacement");
            launch(TRACKS);
        } else if (test == TRACKS) {
            if (outcome != QuestStreamLease.RETURNED || playing || revoked || !clock.paused || clock.ended ||
                    Math.abs(clock.time - 3) > 0.08 || samples < 6 || data.getIntExtra("audioTrack", -1) != 1)
                throw new AssertionError("Headset track selection changed the flat player or the paused picture");
            launch(RENEW);
        } else if (test == RENEW) {
            if (outcome != QuestStreamLease.RETURNED || !playing || !revoked || !clock.paused || clock.ended ||
                    clock.time < 1.9 || clock.time > 2.95 || samples < 4 || renewBefore != 0 || current.decoderDeadline() != renewedUntil)
                throw new AssertionError("Lost playback when renewing a movie and its captions");
            launch(DENIED);
        } else {
            if (outcome != 403 || !"media-http-403".equals(QuestStreamLease.networkError(outcome)))
                throw new AssertionError("Lost HTTP denial on the return to the flat player: " + outcome);
            Log.i(TAG, "Returned and retired all eight remote grants");
            finish();
        }
    }

    /** The emulator has no OpenXR compositor. Read the actual player output in its place. */
    public static final class Receiver extends QuestActivity {
        private static final int SUB_WIDTH = 512, SUB_HEIGHT = 288;

        private static int captionPixels(Image image) {
            if (image.getWidth() != SUB_WIDTH || image.getHeight() != SUB_HEIGHT)
                throw new AssertionError("The subtitle canvas inherited the packed dimensions");
            Image.Plane plane = image.getPlanes()[0];
            java.nio.ByteBuffer pixels = plane.getBuffer();
            int count = 0;
            for (int y = 0; y < SUB_HEIGHT; ++y) {
                for (int x = 0; x < SUB_WIDTH; ++x) {
                    if ((pixels.get(y * plane.getRowStride() + x * plane.getPixelStride() + 3) & 255) != 0) count++;
                }
            }
            return count;
        }

        @Override String runMovie(int width, int height, float pixelAspect, int projection, int packing, boolean swapEyes,
                                 float widthMetres, float distanceMetres, float arcDegrees, float convergenceDegrees,
                                 float subtitleDistanceMetres, float yaw, float pitch, float roll, float lensDegrees,
                                 boolean surroundings, boolean toneMap, boolean depth, boolean traceDepth) {
            if (getIntent().getBooleanExtra("eightK", false)) {
                if (getIntent().getIntExtra("owner", -1) == Process.myPid() || width != 8192 || height != 4096 ||
                        pixelAspect != 1f || packing != 1 || projection != 2 || swapEyes || depth)
                    throw new AssertionError("Invalid 8K VR180 full-width stereo handoff");
                return QuestNetworkPictures.run(this, width, height);
            }
            boolean tracks = getIntent().getBooleanExtra("tracks", false);
            if (getIntent().getIntExtra("owner", -1) == Process.myPid() || width != 256 || height != (tracks ? 144 : 72) ||
                    pixelAspect != 1f || packing != (tracks ? 0 : 1))
                throw new AssertionError("Expected a separate immersive process with two eye rectangles");
            if (tracks) return QuestTrackCheck.run(this);
            boolean spatial = subtitleDistanceMetres > 0;
            boolean reopen = getIntent().getBooleanExtra("reopen", false);
            if (spatial) {
                try {
                    android.system.Os.setenv("MEDIAMANAGER_MPV_LOG",
                        new java.io.File(getFilesDir(), reopen ? "spatial-mpv-gpu-reopen.log" : "spatial-mpv-gpu-remote.log")
                            .getAbsolutePath(), true);
                } catch (android.system.ErrnoException error) { throw new AssertionError(error); }
            }
            String result = readSurfaces(width, height, spatial, reopen, false);
            boolean rewind = getIntent().getBooleanExtra("rewind", false);
            if ((!reopen && !rewind) || result != null || shouldExit(false)) return result;
            // The session destroys its decoder when it becomes invisible. On visibility
            // restoration both output surfaces start empty, under the same bound lease.
            Log.i(TAG, "Reattaching the paused movie to fresh surfaces");
            return readSurfaces(width, height, spatial, reopen, true);
        }

        private String readSurfaces(int width, int height, boolean spatial, boolean reopen, boolean restored) {
            try (ImageReader captions = spatial ? ImageReader.newInstance(SUB_WIDTH, SUB_HEIGHT, PixelFormat.RGBA_8888, 3) : null;
                 ImageReader panel = ImageReader.newInstance(QuestControls.WIDTH, QuestControls.HEIGHT, PixelFormat.RGBA_8888, 3);
                 ImageReader output = ImageReader.newInstance(width, height, PixelFormat.RGBX_8888, 3,
                     HardwareBuffer.USAGE_GPU_COLOR_OUTPUT | HardwareBuffer.USAGE_CPU_READ_OFTEN)) {
                prepareControls(false);
                if (!startVideo(output.getSurface(), spatial ? captions.getSurface() : null,
                        spatial ? SUB_WIDTH : 0, spatial ? SUB_HEIGHT : 0)) return "Decoder setup failed";
                try {
                    boolean rewind = getIntent().getBooleanExtra("rewind", false);
                    // Phase zero is red/blue. Only the rewind starts on the second pair.
                    int phase = restored != rewind ? 1 : 0, ink = -1;
                    boolean eyesReady = false;
                    long resumeAfter = 0;
                    long deadline = SystemClock.uptimeMillis() + 25000;
                    while (SystemClock.uptimeMillis() < deadline) {
                        if (shouldExit(false)) return null;
                        try (Image caption = spatial ? captions.acquireLatestImage() : null;
                             Image image = output.acquireLatestImage()) {
                            if (caption != null) {
                                ink = captionPixels(caption);
                                Log.i(TAG, "Received caption surface with " + ink + " visible pixels");
                            }
                            if (image != null && phase < 2 && !eyesReady) {
                                Image.Plane plane = image.getPlanes()[0];
                                int left = ProjectionActivity.pixel(plane, 64, 36);
                                int right = ProjectionActivity.pixel(plane, 192, 36);
                                if (ProjectionActivity.near(left, phase == 0 ? Color.RED : Color.MAGENTA) &&
                                        ProjectionActivity.near(right, phase == 0 ? Color.BLUE : Color.CYAN)) {
                                    Log.i(TAG, "Read remote eyes " + Integer.toHexString(left) + " " + Integer.toHexString(right));
                                    eyesReady = true;
                                    // Cross the cached-process freeze interval with the library off screen.
                                    if (rewind) resumeAfter = SystemClock.uptimeMillis() + 500;
                                    else if (phase == 0 && !spatial) resumeAfter = SystemClock.uptimeMillis() + 13000;
                                }
                            }
                        }
                        boolean expectCaption = phase == 0 || reopen || getIntent().getBooleanExtra("renew", false);
                        if (eyesReady && SystemClock.uptimeMillis() >= resumeAfter &&
                                (!spatial || (expectCaption ? ink > 100 && ink < SUB_WIDTH * SUB_HEIGHT / 4 : ink == 0))) {
                            if (rewind) {
                                if (restored) {
                                    Log.i(TAG, "Paused rewind restored the first red and blue pictures");
                                    return null;
                                }
                                // Release at the very start of the timeline and lose the display before
                                // polling the next clock. The previous pair was magenta and cyan.
                                drawControls(panel.getSurface(), 576, 44, QuestControls.HIT | QuestControls.WAKE);
                                drawControls(panel.getSurface(), 576, 44, QuestControls.HIT | QuestControls.DOWN | QuestControls.HELD);
                                drawControls(panel.getSurface(), 146, 44, QuestControls.HIT | QuestControls.UP);
                                return null;
                            }
                            if (restored) {
                                Log.i(TAG, "Restored both eyes and " + ink + " visible caption pixels");
                                return null;
                            }
                            if (spatial) Log.i(TAG, "Remote subtitle pixels at phase " + phase + " = " + ink);
                            eyesReady = false;
                            phase++;
                            // Resume on red/blue and pause on magenta/cyan with the actual immersive controls.
                            drawControls(panel.getSurface(), 576, 120, QuestControls.HIT | QuestControls.WAKE);
                            drawControls(panel.getSurface(), 576, 120, QuestControls.HIT | QuestControls.DOWN | QuestControls.HELD);
                            int action = drawControls(panel.getSurface(), 576, 120, QuestControls.HIT | QuestControls.UP);
                            if ((action & QuestControls.TOGGLE) == 0) throw new AssertionError("Missed playback control");
                            try (Image rendered = panel.acquireLatestImage()) {
                                if (rendered == null) throw new AssertionError("Missing playback controls");
                            }
                            if (shouldExit(false)) return null;
                            if (reopen && phase == 2) return null;
                        }
                        SystemClock.sleep(10);
                    }
                    throw new AssertionError("Timed out reading the remote movie at phase " + phase
                            + ", eyes ready " + eyesReady + ", subtitle pixels " + ink);
                } finally { stopVideo(); }
            }
        }
    }
}
