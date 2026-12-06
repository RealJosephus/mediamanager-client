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
import android.system.ErrnoException;
import android.system.Os;
import android.util.Log;
import android.view.PixelCopy;
import android.view.SurfaceHolder;
import android.view.SurfaceView;
import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.nio.ByteBuffer;
import java.util.Arrays;
import java.util.BitSet;
import java.util.HashSet;

/** Reads the libass surface and checks the corresponding uncaptioned video surface. */
public final class SpatialSubtitleActivity extends Activity implements SurfaceHolder.Callback {
    private static final int WIDTH = 512, HEIGHT = 288;
    private ImageReader subtitles;
    private File movie;
    private SurfaceHolder output;
    private long player;
    private int stage;
    private boolean pausedVideo, pausedCaption;
    private BitSet[] openingGlyphs;
    private int lastYellow, lastCyan, lastTransparent;

    @Override public void onCreate(Bundle state) {
        super.onCreate(state);
        File log = new File(getFilesDir(), "spatial-mpv.log");
        try { Os.setenv("MEDIAMANAGER_MPV_LOG", log.getAbsolutePath(), true); }
        catch (ErrnoException error) { throw new IllegalStateException(error); }
        movie = new File(getFilesDir(), "spatial-captions.mkv");
        try (InputStream input = getAssets().open("spatial-captions.mkv"); FileOutputStream out = new FileOutputStream(movie)) {
            byte[] buffer = new byte[16384];
            int count;
            while ((count = input.read(buffer)) != -1) out.write(buffer, 0, count);
        } catch (IOException error) { throw new IllegalStateException(error); }
        SurfaceView picture = new SurfaceView(this);
        picture.getHolder().addCallback(this);
        setContentView(picture);
    }

    @Override public void surfaceCreated(SurfaceHolder holder) {
        output = holder;
        subtitles = ImageReader.newInstance(WIDTH, HEIGHT, PixelFormat.RGBA_8888, 3);
        subtitles.setOnImageAvailableListener(this::readCaption, new Handler(Looper.getMainLooper()));
        player = PlaybackSurface.attach(holder.getSurface(), subtitles.getSurface(), true);
        PlaybackSurface.spatialSubtitles(player, 1, WIDTH, HEIGHT);
        if (!getIntent().getBooleanExtra("gpu", false)) PlaybackSurface.videoOutput(player, true);
        PlaybackSurface.load(player, movie.getAbsolutePath(), 2, false);
    }

    private void readCaption(ImageReader reader) {
        int yellow = 0, cyan = 0, transparent = 0;
        BitSet[] glyphs = {new BitSet(), new BitSet(), new BitSet()};
        try (Image image = reader.acquireLatestImage()) {
            if (image == null) return;
            if (image.getWidth() != WIDTH || image.getHeight() != HEIGHT) throw new AssertionError("Incorrect subtitle canvas");
            Image.Plane plane = image.getPlanes()[0];
            ByteBuffer rgba = plane.getBuffer();
            for (int y = 0; y < HEIGHT; y += 2) {
                for (int x = 0; x < WIDTH; x += 2) {
                    int offset = y * plane.getRowStride() + x * plane.getPixelStride();
                    int alpha = rgba.get(offset + 3) & 255;
                    if (alpha == 0) { transparent++; continue; }
                    // Three equally spaced text cells share the same baseline and local origin.
                    if (y >= 128 && y < 224 && x >= 64 && x < 448) {
                        int column = (x - 64) / 128, localX = (x - 64) % 128;
                        if (alpha >= 128) glyphs[column].set((y - 128) / 2 * 64 + localX / 2);
                        continue;
                    }
                    // The authored ASS rectangle occupies (46,27) to (90,42) on a 256x144 script canvas.
                    if (x < 90 || x > 182 || y < 52 || y > 86) throw new AssertionError("Caption is outside its authored position");
                    int red = rgba.get(offset) & 255, green = rgba.get(offset + 1) & 255, blue = rgba.get(offset + 2) & 255;
                    if (alpha > 240 && red > 230 && green > 230 && blue < 15) yellow++;
                    if (alpha > 240 && red < 15 && green > 230 && blue > 230) cyan++;
                }
            }
        }
        lastYellow = yellow;
        lastCyan = cyan;
        lastTransparent = transparent;
        if (transparent < WIDTH * HEIGHT / 4 * 0.9) throw new AssertionError("Subtitle surface background is opaque");
        if (stage == 0 && yellow > 500 && cyan == 0) {
            int distinct = new HashSet<>(Arrays.asList(glyphs)).size();
            Log.i("MMSpatialSubs", "System glyph samples: " + glyphs[0].cardinality() + ", "
                  + glyphs[1].cardinality() + ", " + glyphs[2].cardinality() + "; distinct shapes: " + distinct);
            // Simultaneous ASS events arrive in separate Matroska packets. Advance only after
            // all three different glyphs have actually appeared in the same captured image.
            if (distinct != glyphs.length) return;
            for (BitSet glyph : glyphs) if (glyph.cardinality() < 20) return;
            openingGlyphs = glyphs;
            Log.i("MMSpatialSubs", "Yellow subtitle samples: " + yellow + ", transparent: " + transparent);
            stage++;
            PlaybackSurface.pause(player, true);
            PlaybackSurface.seekTo(player, 40);
            checkVideo(SystemClock.uptimeMillis() + 5000);
            new Handler(Looper.getMainLooper()).postDelayed(() -> {
                if (stage == 1 && player != 0)
                    throw new AssertionError("Paused surface mismatch: " + PlaybackSurface.snapshot(player)
                        + ", video=" + pausedVideo + ", yellow=" + lastYellow
                        + ", cyan=" + lastCyan + ", transparent=" + lastTransparent);
            }, 10000);
        } else if (stage == 1 && !pausedCaption && cyan > 500 && yellow == 0 && Arrays.equals(openingGlyphs, glyphs)) {
            Log.i("MMSpatialSubs", "Paused cyan subtitle samples: " + cyan + ", transparent: " + transparent);
            pausedCaption = true;
            releaseWhenVerified();
        } else if (stage == 2 && transparent == WIDTH * HEIGHT / 4) {
            stage++;
            Log.i("MMSpatialSubs", "Subtitle canvas cleared after release: " + transparent);
            finish();
        }
    }

    private void checkVideo(long deadline) {
        if (stage != 1 || player == 0) return;
        Handler main = new Handler(Looper.getMainLooper());
        Bitmap bitmap = Bitmap.createBitmap(128, 72, Bitmap.Config.ARGB_8888);
        PixelCopy.request(output.getSurface(), bitmap, result -> {
            try {
                if (stage != 1 || player == 0) return;
                int center = bitmap.getPixel(64, 36);
                if (result != PixelCopy.SUCCESS || Color.red(center) < 200 || Color.green(center) > 40 || Color.blue(center) < 200) {
                    if (SystemClock.uptimeMillis() >= deadline)
                        throw new AssertionError("Missing paused magenta frame: " + result + ", "
                            + Integer.toHexString(center) + ", playback=" + PlaybackSurface.snapshot(player)
                            + ", yellow=" + lastYellow + ", cyan=" + lastCyan);
                    main.postDelayed(() -> checkVideo(deadline), 80);
                    return;
                }
                for (int y = 0; y < bitmap.getHeight(); y++) {
                    for (int x = 0; x < bitmap.getWidth(); x++) {
                        int color = bitmap.getPixel(x, y);
                        if (Color.green(color) > 210 && Color.blue(color) > 210)
                            throw new AssertionError("The spatial subtitle was also drawn into the movie");
                    }
                }
                Log.i("MMSpatialSubs", "Uncaptioned paused video: " + Integer.toHexString(center)
                      + ", playback=" + PlaybackSurface.snapshot(player));
                pausedVideo = true;
                releaseWhenVerified();
            } finally { bitmap.recycle(); }
        }, main);
    }

    private void releaseWhenVerified() {
        if (!pausedVideo || !pausedCaption) return;
        stage++;
        PlaybackSurface.release(player);
        player = 0;
    }

    @Override public void surfaceChanged(SurfaceHolder holder, int format, int width, int height) {}
    @Override public void surfaceDestroyed(SurfaceHolder holder) {
        if (player != 0) { PlaybackSurface.release(player); player = 0; }
        if (subtitles != null) {
            subtitles.setOnImageAvailableListener(null, null);
            subtitles.close();
            subtitles = null;
        }
    }
}
