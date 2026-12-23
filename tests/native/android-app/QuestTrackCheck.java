// SPDX-License-Identifier: GPL-3.0-or-later
package dev.mediamanager.playback;

import android.graphics.Color;
import android.graphics.PixelFormat;
import android.hardware.HardwareBuffer;
import android.media.Image;
import android.media.ImageReader;
import android.os.SystemClock;
import android.util.Log;
import static dev.mediamanager.playback.QuestControls.*;

/** Select real tracks on a paused movie, then replace all three surfaces twice. */
final class QuestTrackCheck {
    private static final String TAG = "MMQuestStream";
    private static final int AUDIO_MENU = 156, SUBTITLE_MENU = 436;
    private static final int OFF = 0, EMBEDDED = 1, SIDECAR = 2;
    private final QuestActivity activity;
    private final ImageReader output, captions, panel;
    private boolean movie;
    private int visible = -1;

    private QuestTrackCheck(QuestActivity activity, ImageReader output, ImageReader captions, ImageReader panel) {
        this.activity = activity;
        this.output = output;
        this.captions = captions;
        this.panel = panel;
    }

    private void sample() {
        if (activity.shouldExit(false)) throw new AssertionError("Playback ended while switching tracks");
        try (Image image = output.acquireLatestImage(); Image caption = captions.acquireLatestImage()) {
            if (image != null) {
                int center = ProjectionActivity.pixel(image.getPlanes()[0], 128, 72);
                if (!ProjectionActivity.near(center, Color.GREEN)) throw new AssertionError("Lost the paused green picture");
                movie = true;
            }
            if (caption != null) {
                Image.Plane plane = caption.getPlanes()[0];
                java.nio.ByteBuffer pixels = plane.getBuffer();
                int ink = 0, yellow = 0;
                for (int y = 0; y < caption.getHeight(); y++) {
                    for (int x = 0; x < caption.getWidth(); x++) {
                        int offset = y * plane.getRowStride() + x * plane.getPixelStride();
                        if ((pixels.get(offset + 3) & 255) == 0) continue;
                        ink++;
                        if (ProjectionActivity.near(ProjectionActivity.pixel(plane, x, y), Color.YELLOW)) yellow++;
                    }
                }
                visible = yellow > 500 ? EMBEDDED : ink > 100 ? SIDECAR : OFF;
            }
        }
    }

    private void await(int expected, boolean fresh) {
        long deadline = SystemClock.uptimeMillis() + 12000;
        long since = 0;
        while (SystemClock.uptimeMillis() < deadline) {
            sample();
            if (movie && (visible == expected || (fresh && expected == OFF && visible == -1))) {
                if (since == 0) since = SystemClock.uptimeMillis();
                if (SystemClock.uptimeMillis() - since >= 650) return;
            } else since = 0;
            SystemClock.sleep(10);
        }
        throw new AssertionError("Expected spatial caption " + expected + ", got " + visible + ", movie=" + movie);
    }

    private int frame(int x, int y, int flags) {
        SystemClock.sleep(42);
        return activity.drawControls(panel.getSurface(), x, y, SPATIAL | HIT | flags);
    }

    private void click(int x, int y, int selected, int count) {
        frame(x, y, WAKE);
        try (Image ignored = panel.acquireLatestImage()) { }
        frame(x, y, DOWN | HELD);
        try (Image ignored = panel.acquireLatestImage()) { }
        int state = frame(x, y, UP);
        try (Image menu = panel.acquireLatestImage()) {
            if (((state & SUBMENU) != 0) != (selected >= 0) || menu == null)
                throw new AssertionError("Incorrect track menu transition at " + x + ", " + y);
            for (int i = 0; i < count; ++i) {
                int fill = ProjectionActivity.pixel(menu.getPlanes()[0], 64 + i * 373, 106);
                if ((Color.red(fill) > 180) != (i == selected))
                    throw new AssertionError("Incorrect track selection for menu " + x + " at " + i + ", expected " + selected);
            }
        }
    }

    private void change(int pass) {
        int initial = pass == 0 ? SIDECAR : pass == 1 ? OFF : EMBEDDED;
        await(initial, true);
        click(AUDIO_MENU, 194, pass == 0 ? 0 : 1, 2);
        click(576, 120, -1, 0); // Keep the second (AC-3) track across both replacements.
        click(SUBTITLE_MENU, 194, initial, 3);
        if (pass == 2) Log.i(TAG, "Re-enabling the external caption on demand");
        click(pass == 0 ? 202 : pass == 1 ? 576 : 950, 120, -1, 0);
        await(pass == 0 ? OFF : pass == 1 ? EMBEDDED : SIDECAR, false);
        if (pass == 0) Log.i(TAG, "Disabled the external caption before replacing the decoder");
        Log.i(TAG, "Verified audio and caption selection on decoder " + (pass + 1));
    }

    static String run(QuestActivity activity) {
        for (int pass = 0; pass < 3; pass++) {
            try (ImageReader output = ImageReader.newInstance(256, 144, PixelFormat.RGBX_8888, 3,
                     HardwareBuffer.USAGE_GPU_COLOR_OUTPUT | HardwareBuffer.USAGE_CPU_READ_OFTEN);
                 ImageReader captions = ImageReader.newInstance(512, 288, PixelFormat.RGBA_8888, 3);
                 ImageReader panel = ImageReader.newInstance(WIDTH, HEIGHT, PixelFormat.RGBA_8888, 3)) {
                activity.prepareControls(false);
                if (!activity.startVideo(output.getSurface(), captions.getSurface(), 512, 288))
                    return "Cannot attach the multi-track movie";
                try { new QuestTrackCheck(activity, output, captions, panel).change(pass); }
                finally { activity.stopVideo(); }
            }
        }
        return null;
    }
}
