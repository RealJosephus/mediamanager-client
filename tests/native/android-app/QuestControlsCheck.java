// SPDX-License-Identifier: GPL-3.0-or-later
package dev.mediamanager.playback;

import android.graphics.Canvas;
import android.graphics.Color;
import android.graphics.Paint;
import android.graphics.PixelFormat;
import android.graphics.PorterDuff;
import android.media.Image;
import android.media.ImageReader;
import android.view.Surface;
import static dev.mediamanager.playback.QuestControls.*;

/** Read back real Surface pixels at fixed frame times, including the last frame of the idle fade. */
final class QuestControlsCheck {
    static { System.loadLibrary("zipdepth_fixture"); }
    private static native float[] buttonFrames(int hand, boolean lost);
    private final QuestControls panel;
    private final ImageReader output;
    private long time = 10000;
    private static final int CAPABILITIES = SUPPORTS_ROOM | SUPPORTS_DEPTH;

    QuestControlsCheck(QuestControls panel, ImageReader output) {
        this.panel = panel;
        this.output = output;
    }

    private static int alpha(Image.Plane plane, int x, int y) {
        return plane.getBuffer().get(plane.getRowStride() * y + x * plane.getPixelStride() + 3) & 255;
    }

    private int frame(float x, float y, int flags, boolean seekable, int opacity) {
        time += 40;
        int result = panel.frameAt(output.getSurface(), x, y, flags | CAPABILITIES, 0, 10, 90, true, seekable, time);
        if ((result & DISPLAY) == 0) throw new AssertionError("Shared captions must stay submitted");
        try (Image image = output.acquireLatestImage()) {
            if (opacity >= 0) {
                if (image == null) throw new AssertionError("No control frame for opacity " + opacity);
                Image.Plane plane = image.getPlanes()[0];
                if (!ProjectionActivity.near(ProjectionActivity.pixel(plane, WIDTH / 2, CAPTIONS / 2), Color.GREEN)
                        || alpha(plane, 40, 40) != 0) throw new AssertionError("Caption plane changed");
                int ink = alpha(plane, 506, CAPTIONS + 120);
                if (opacity == 0 ? ink != 0 : opacity == 255 ? ink < 240 : ink <= 0 || ink >= 240)
                    throw new AssertionError("Unexpected control alpha " + ink + " at " + opacity);
            }
        }
        return result & ~DISPLAY;
    }

    private void click(int x, int y, int expected) {
        if (frame(x, y, HIT | DOWN | HELD, true, -1) != 0 || frame(x, y, HIT | UP, true, -1) != expected)
            throw new AssertionError("Wrong action for " + x + " " + y);
    }

    private void twoHands() {
        for (int hand = 0; hand < 2; hand++) {
            for (boolean lost : new boolean[]{true, false}) {
                float[] events = buttonFrames(hand, lost);
                if (events == null || events.length != 12) throw new AssertionError("Invalid controller sequence");
                for (int i = 0; i < 4; i++) {
                    int flags = (int)events[3 * i];
                    int result = frame(events[3 * i + 1], events[3 * i + 2], flags, true, -1);
                    if (result != (i == 3 && !lost ? TOGGLE : 0))
                        throw new AssertionError("Incorrect dual controller action at frame " + i + " for hand " + hand);
                }
            }
        }
    }

    static void run() {
        try (ImageReader output = ImageReader.newInstance(WIDTH, HEIGHT + CAPTIONS, PixelFormat.RGBA_8888, 3);
             QuestControls panel = new QuestControls(true, "{\"play\":\"Start\",\"audio\":false}", new QuestTracks(-1, 0, null))) {
            if (!"Start".equals(panel.word("play", "Play")) || !"Audio".equals(panel.word("audio", "Audio")))
                throw new AssertionError("Session labels or fallback unavailable");
            Surface captions = panel.captureCaptions(514, 288);
            Canvas canvas = captions.lockCanvas(null);
            try {
                canvas.drawColor(Color.TRANSPARENT, PorterDuff.Mode.CLEAR);
                Paint paint = new Paint();
                paint.setColor(Color.GREEN);
                canvas.drawRect(210, 110, 300, 180, paint);
            } finally { captions.unlockCanvasAndPost(canvas); }
            QuestControlsCheck check = new QuestControlsCheck(panel, output);
            check.frame(576, 120, HIT, true, 255);
            check.twoHands();
            check.click(576, 120, TOGGLE);
            check.click(156, 194, BACKGROUND);
            check.click(436, 194, CONVERT);
            check.click(716, 194, CENTER);
            check.click(996, 194, EXIT);
            check.frame(576, 120, HIT | DOWN | HELD, true, -1);
            check.frame(576, 120, CANCEL, true, -1);
            if (check.frame(576, 120, HIT | UP, true, -1) != 0) throw new AssertionError("Lost aim activated play");
            check.frame(576, 120, HIT | DOWN | HELD, true, -1);
            if (check.frame(0, 0, UP, true, -1) != 0) throw new AssertionError("Release outside triggered play");
            check.frame(576, 44, HIT | DOWN | HELD, true, -1);
            check.frame(412, 44, HIT | UP, false, -1);
            if (Double.isFinite(panel.takeSeek())) throw new AssertionError("Seek committed after losing availability");
            check.time += 3210;
            check.frame(412, 44, HIT, false, 128);
            check.time += 250;
            check.frame(412, 44, HIT, false, 0);
            check.click(576, 120, 0); // First press wakes the hidden panel.
            check.click(576, 120, TOGGLE);
        }
    }
}
