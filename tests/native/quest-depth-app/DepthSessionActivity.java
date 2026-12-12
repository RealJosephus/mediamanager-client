// SPDX-License-Identifier: GPL-3.0-or-later
package dev.mediamanager.playback;

import android.graphics.PixelFormat;
import android.hardware.HardwareBuffer;
import android.media.Image;
import android.media.ImageReader;
import android.os.Process;
import android.os.SystemClock;
import java.io.FileOutputStream;
import java.io.IOException;
import java.nio.ByteBuffer;

/** Android supplies the decoder, audio clock, GPU and lifecycle. There is no XR compositor on this device. */
public final class DepthSessionActivity extends QuestActivity {
    @Override String runMovie(int width, int height, float pixelAspect, int projection, int packing, boolean swapEyes,
                              float widthMetres, float distanceMetres, float arcDegrees, float convergenceDegrees,
                              float subtitleDistanceMetres, float yaw, float pitch, float roll, float lensDegrees,
                              boolean surroundings, boolean toneMap, boolean depth, boolean traceDepth) {
        if (width != 1024 || height != 288 || pixelAspect != 1f || !depth || !traceDepth || packing != 1 || projection != 0 ||
                getIntent().getIntExtra("ownerPid", Process.myPid()) == Process.myPid())
            throw new AssertionError("Expected the traced depth session in the immersive process");
        try (DepthPlaybackActivity.Display display = new DepthPlaybackActivity.Display();
             ImageReader output = ImageReader.newInstance(width, height, PixelFormat.RGBA_8888, 4,
                 HardwareBuffer.USAGE_GPU_COLOR_OUTPUT | HardwareBuffer.USAGE_CPU_READ_OFTEN)) {
            if (!startVideo(output.getSurface(), null, 0, 0)) return "Could not attach the immersive surfaces";
            try {
                boolean soak = getIntent().getBooleanExtra("soak", false);
                long deadline = SystemClock.uptimeMillis() + (soak ? 2400000 : 90000);
                long lastSample = 0;
                boolean running = false;
                while (SystemClock.uptimeMillis() < deadline) {
                    if (shouldExit(false)) return running ? null : "Playback stopped before producing stereo";
                    if (!presentVideo(true) && running)
                        throw new AssertionError("The headset lost the movie layer after playback started");
                    if (!display.isCurrent()) throw new AssertionError("Lost the activity's EGL context");
                    try (Image image = output.acquireLatestImage()) {
                        if (image != null && !running && stereo(image)) {
                            recordDepth(0, 0); // Keep the actual count of XR frames at zero.
                            if (shouldExit(true)) return "Could not resume the paused movie";
                            running = true;
                        } else if (image != null && running && SystemClock.uptimeMillis() - lastSample >= (soak ? 1000 : 250)) {
                            recordDepth(0, 0);
                            lastSample = SystemClock.uptimeMillis();
                        }
                    }
                    SystemClock.sleep(4);
                }
                return "Playback did not reach end of file";
            } finally { stopVideo(); }
        }
    }

    private boolean stereo(Image frame) {
        Image.Plane plane = frame.getPlanes()[0];
        ByteBuffer data = plane.getBuffer();
        int half = frame.getWidth() * 2;
        if (plane.getPixelStride() != 4) throw new AssertionError("Invalid RGBA stride");
        int differences = 0;
        for (int y = 0; y < frame.getHeight(); y += 4) {
            for (int x = 0, row = y * plane.getRowStride(); x < half; x += 16) {
                if (data.get(row + x) != data.get(row + half + x)) differences++;
            }
        }
        if (differences < 100) return false;
        try (FileOutputStream stream = openFileOutput("session.rgba", MODE_PRIVATE)) {
            byte[] line = new byte[half * 2];
            for (int y = 0; y < frame.getHeight(); y++) {
                data.position(y * plane.getRowStride());
                data.get(line);
                stream.write(line);
            }
        } catch (IOException error) { throw new IllegalStateException(error); }
        return true;
    }
}
