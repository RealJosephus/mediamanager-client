package dev.mediamanager.playback;

import android.app.Activity;
import android.graphics.Bitmap;
import android.graphics.Color;
import android.graphics.PixelFormat;
import android.media.Image;
import android.media.ImageReader;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.os.SystemClock;
import android.util.Log;
import android.view.PixelCopy;
import android.view.Surface;
import android.view.SurfaceHolder;
import android.view.SurfaceView;
import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.nio.ByteBuffer;
import java.util.Arrays;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;

/** Exercise both Android output paths with a separate Quest-sized caption plane. */
public final class DualSubtitleActivity extends Activity implements SurfaceHolder.Callback {
    static { System.loadLibrary("dual_subtitles_fixture"); }
    private static final String TAG = "MMDualSubs";
    private static final int WIDTH = 512, HEIGHT = 288;
    private ImageReader captions;
    private Surface picture;
    private int[] graphic;
    private native void render(Surface movie, Surface overlay, String path, boolean gpu);

    @Override public void onCreate(Bundle state) {
        super.onCreate(state);
        SurfaceView view = new SurfaceView(this);
        view.getHolder().addCallback(this);
        setContentView(view);
    }

    @Override public void surfaceCreated(SurfaceHolder holder) {
        picture = holder.getSurface();
        boolean gpu = getIntent().getBooleanExtra("gpu", false);
        new Thread(() -> {
            File movie = new File(getFilesDir(), "dual-captions.mkv");
            try (InputStream input = getAssets().open(movie.getName()); FileOutputStream out = new FileOutputStream(movie)) {
                byte[] buffer = new byte[16384];
                int count;
                while ((count = input.read(buffer)) != -1) out.write(buffer, 0, count);
            } catch (IOException error) { throw new IllegalStateException(error); }
            try (ImageReader plane = ImageReader.newInstance(WIDTH, HEIGHT, PixelFormat.RGBA_8888, 3)) {
                captions = plane;
                render(picture, plane.getSurface(), movie.getAbsolutePath(), gpu);
            }
            Log.i(TAG, "Passed independent ASS and PGS visibility, gpu=" + gpu);
            runOnUiThread(this::finish);
        }, "dual-subtitles").start();
    }

    @Override public void surfaceChanged(SurfaceHolder holder, int format, int width, int height) {}
    @Override public void surfaceDestroyed(SurfaceHolder holder) {}

    // Called on the test thread after each libmpv command. Count both regions
    // in the same RGBA image, including a transparent clear between toggles.
    private void expectFrame(int mask) throws InterruptedException {
        long deadline = SystemClock.uptimeMillis() + 8000;
        int upper = 0, lower = 0, transparent = 0;
        while (SystemClock.uptimeMillis() < deadline) {
            try (Image image = captions.acquireLatestImage()) {
                if (image == null) { SystemClock.sleep(10); continue; }
                if (image.getWidth() != WIDTH || image.getHeight() != HEIGHT) throw new AssertionError("Wrong overlay dimensions");
                Image.Plane plane = image.getPlanes()[0];
                ByteBuffer rgba = plane.getBuffer();
                int[] pixels = new int[WIDTH * HEIGHT];
                upper = lower = transparent = 0;
                for (int y = 0; y < HEIGHT; y++) {
                    for (int x = 0; x < WIDTH; x++) {
                        int p = y * plane.getRowStride() + x * plane.getPixelStride();
                        int alpha = rgba.get(p + 3) & 255;
                        int red = rgba.get(p) & 255, green = rgba.get(p + 1) & 255, blue = rgba.get(p + 2) & 255;
                        if (red > alpha || green > alpha || blue > alpha) {
                            throw new AssertionError("Invalid premultiplied pixel at " + x + "," + y
                                + " RGBA=" + red + "," + green + "," + blue + "," + alpha);
                        }
                        if (alpha == 0) { transparent++; continue; }
                        pixels[y * WIDTH + x] = (red << 24) | (green << 16) | (blue << 8) | alpha;
                        if (alpha < 200 || red < 190 || green < 190 || blue < 190) continue;
                        if (y < HEIGHT / 2) upper++; else lower++;
                    }
                }
                if (mask == 7) {
                    if (transparent != WIDTH * HEIGHT * 3 / 4) continue;
                } else if (transparent < WIDTH * HEIGHT * 4 / 5 || (mask == 0 && transparent != WIDTH * HEIGHT)) continue;
                if (mask < 4) {
                    if ((mask & 1) == 0 ? upper != 0 : upper < 500) continue;
                    if ((mask & 2) == 0 ? lower != 0 : lower < 500) continue;
                    if (mask == 2) {
                        if (graphic == null) graphic = pixels;
                        if (!Arrays.equals(graphic, pixels)) continue;
                    }
                } else if (!matchesLayout(mask, pixels)) continue;
            }
            Log.i(TAG, "mask=" + mask + " upper=" + upper + " lower=" + lower + " clear=" + transparent);
            if (mask == 3 || mask == 5) expectUncaptionedMovie();
            return;
        }
        throw new AssertionError("Missing mask " + mask + " upper=" + upper + " lower=" + lower + " clear=" + transparent);
    }

    // Both PGS planes were muxed from the same display sets. Reversing their
    // translations must recover the exact RGBA values of the isolated plane.
    // Check clear pixels too, including the previous positions after redraw.
    private boolean matchesLayout(int mask, int[] pixels) {
        if (graphic == null) throw new AssertionError("Missing isolated PGS reference");
        int[] expected = new int[pixels.length];
        if (mask == 4) {
            // Composite the isolated premultiplied plane over itself using
            // mpv's integer source-over rule, including the antialiased edge.
            for (int i = 0; i < pixels.length; i++) {
                int inverse = 255 - (graphic[i] & 255);
                for (int shift = 0; shift < 32; shift += 8) {
                    int channel = (graphic[i] >>> shift) & 255;
                    expected[i] |= (channel + channel * inverse / 255) << shift;
                }
            }
            return comparePixels(mask, expected, pixels);
        }
        // Resampling may leave isolated faint rows around the white box.
        // Measure the solid core in each image to find both translations,
        // then require every channel of every pixel to match, fringes too.
        int first = HEIGHT, last = -1, top = HEIGHT, bottom = -1;
        for (int i = 0; i < pixels.length; i++) {
            int y = i / WIDTH;
            if ((graphic[i] >>> 24) >= 190) {
                first = Math.min(first, y);
                last = Math.max(last, y);
            }
            if ((pixels[i] >>> 24) >= 190) {
                top = Math.min(top, y);
                bottom = Math.max(bottom, y);
            }
        }
        if (last < first || bottom < top) return false;
        int[] shifts = { top - first, bottom - last };
        if (last + shifts[0] >= first + shifts[1] || (mask == 5 && shifts[1] != 0) ||
            (mask == 6 && (top > HEIGHT / 8 || first + shifts[1] < HEIGHT * 3 / 4)) ||
            (mask == 7 && top < HEIGHT * 3 / 4)) return false;
        if (mask == 7) Arrays.fill(expected, WIDTH * HEIGHT * 3 / 4, expected.length, 255);
        for (int i = 0; i < pixels.length; i++) {
            if (graphic[i] == 0) continue;
            for (int shift : shifts) {
                int index = i + shift * WIDTH;
                if (index < 0 || index >= pixels.length) return false;
                expected[index] = mask == 7 ? graphic[i] | 255 : graphic[i];
            }
        }
        if (!comparePixels(mask, expected, pixels)) return false;
        Log.i(TAG, "Verified RGBA mask=" + mask + " translations=" + Arrays.toString(shifts));
        return true;
    }

    private static boolean comparePixels(int mask, int[] expected, int[] pixels) {
        for (int i = 0; i < pixels.length; i++) {
            if (expected[i] == pixels[i]) continue;
            Log.w(TAG, "Mask " + mask + " mismatch at " + (i % WIDTH) + "," + (i / WIDTH)
                + " expected=" + Integer.toHexString(expected[i]) + " actual=" + Integer.toHexString(pixels[i]));
            return false;
        }
        return true;
    }

    private void expectUncaptionedMovie() throws InterruptedException {
        long deadline = SystemClock.uptimeMillis() + 5000;
        Handler main = new Handler(Looper.getMainLooper());
        while (SystemClock.uptimeMillis() < deadline) {
            CountDownLatch copied = new CountDownLatch(1);
            int[] status = new int[1];
            Bitmap bitmap = Bitmap.createBitmap(128, 72, Bitmap.Config.ARGB_8888);
            PixelCopy.request(picture, bitmap, code -> { status[0] = code; copied.countDown(); }, main);
            if (!copied.await(2, TimeUnit.SECONDS)) throw new AssertionError("Movie copy stalled");
            try {
                int center = bitmap.getPixel(64, 36);
                if (status[0] == PixelCopy.SUCCESS && Color.green(center) > 200 && Color.red(center) < 40 && Color.blue(center) < 40) {
                    for (int y = 0; y < 72; y++) for (int x = 0; x < 128; x++) {
                        int color = bitmap.getPixel(x, y);
                        if (Color.red(color) > 180 && Color.blue(color) > 180)
                            throw new AssertionError("Spatial subtitles leaked into the movie");
                    }
                    return;
                }
            } finally { bitmap.recycle(); }
            SystemClock.sleep(40);
        }
        throw new AssertionError("Expected the decoded green movie in the video surface");
    }
}
