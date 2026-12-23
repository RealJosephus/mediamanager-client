// SPDX-License-Identifier: GPL-3.0-or-later
package dev.mediamanager.playback;

import android.graphics.Color;
import android.graphics.PixelFormat;
import android.hardware.HardwareBuffer;
import android.media.Image;
import android.media.ImageReader;
import android.os.SystemClock;
import android.util.Log;

/** Read the decoder's full-size surface in place of the unavailable headset compositor. */
final class QuestNetworkPictures {
    private static final int[] LEFT = { Color.RED, Color.MAGENTA, Color.YELLOW };
    private static final int[] RIGHT = { Color.BLUE, Color.CYAN, Color.GREEN };

    static String run(QuestActivity activity, int width, int height) {
        try (ImageReader output = ImageReader.newInstance(width, height, PixelFormat.RGBX_8888, 3,
                  HardwareBuffer.USAGE_GPU_COLOR_OUTPUT | HardwareBuffer.USAGE_CPU_READ_OFTEN);
             ImageReader panel = ImageReader.newInstance(QuestControls.WIDTH, QuestControls.HEIGHT, PixelFormat.RGBA_8888, 3)) {
            activity.prepareControls(false);
            if (!activity.startVideo(output.getSurface(), null, 0, 0)) return "8K network decoder setup failed";
            try {
                for (int step = 0; step < 4; ++step) {
                    int frame = step % 3;
                    if (step > 0) seek(activity, panel, frame);
                    picture(activity, output, frame);
                }
            } finally { activity.stopVideo(); }
        }
        return null;
    }

    private static void seek(QuestActivity activity, ImageReader panel, int frame) {
        // Release at a third of the 50 ms timeline per picture, then rewind to zero.
        float x = 146 + (QuestControls.WIDTH - 292) * frame / 3f;
        for (int event : new int[]{QuestControls.WAKE, QuestControls.DOWN | QuestControls.HELD, QuestControls.UP}) {
            SystemClock.sleep(42); // Pass the panel's 32 ms redraw interval.
            activity.drawControls(panel.getSurface(), x, 44, QuestControls.HIT | event);
            try (Image image = panel.acquireLatestImage()) {
                if (image == null && event == QuestControls.UP) throw new AssertionError("Missing timeline on release");
            }
        }
    }

    private static void picture(QuestActivity activity, ImageReader output, int frame) {
        long deadline = SystemClock.uptimeMillis() + 35000;
        long seen = 0;
        int left = 0, right = 0;
        while (SystemClock.uptimeMillis() < deadline) {
            if (activity.shouldExit(false)) throw new AssertionError("8K network decoder exited at " + frame);
            try (Image image = output.acquireLatestImage()) {
                if (image != null) {
                    if (image.getWidth() != 8192 || image.getHeight() != 4096) throw new AssertionError("Resized 8K output");
                    Image.Plane plane = image.getPlanes()[0];
                    left = ProjectionActivity.pixel(plane, 2048, 2048);
                    right = ProjectionActivity.pixel(plane, 6144, 2048);
                    if (ProjectionActivity.near(left, LEFT[frame]) && ProjectionActivity.near(right, RIGHT[frame])) {
                        if (seen == 0) seen = SystemClock.uptimeMillis();
                    } else seen = 0;
                }
            }
            // Cross a real 250 ms activity clock sample while paused on the selected pair.
            if (seen > 0 && SystemClock.uptimeMillis() - seen >= 300) {
                Log.i("MMQuestStream", "8K pair " + frame + " eyes " + Integer.toHexString(left) + " " + Integer.toHexString(right));
                return;
            }
            SystemClock.sleep(10);
        }
        throw new AssertionError("Missing paused 8K pair " + frame + " " + Integer.toHexString(left) + " " + Integer.toHexString(right));
    }
}
