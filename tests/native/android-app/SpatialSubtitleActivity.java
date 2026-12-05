package dev.mediamanager.playback;

import android.app.Activity;
import android.graphics.PixelFormat;
import android.media.Image;
import android.media.ImageReader;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.util.Log;
import android.view.SurfaceHolder;
import android.view.SurfaceView;
import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.nio.ByteBuffer;

/** Reads the actual libass surface separately from the MediaCodec output. */
public final class SpatialSubtitleActivity extends Activity implements SurfaceHolder.Callback {
    private static final int WIDTH = 512, HEIGHT = 288;
    private ImageReader subtitles;
    private File movie;
    private long player;
    private int stage;

    @Override public void onCreate(Bundle state) {
        super.onCreate(state);
        movie = new File(getFilesDir(), "spatial-captions.mkv");
        try (InputStream input = getAssets().open("tv-colors.mkv"); FileOutputStream out = new FileOutputStream(movie)) {
            byte[] buffer = new byte[16384];
            int count;
            while ((count = input.read(buffer)) != -1) out.write(buffer, 0, count);
        } catch (IOException error) { throw new IllegalStateException(error); }
        SurfaceView picture = new SurfaceView(this);
        picture.getHolder().addCallback(this);
        setContentView(picture);
    }

    @Override public void surfaceCreated(SurfaceHolder holder) {
        subtitles = ImageReader.newInstance(WIDTH, HEIGHT, PixelFormat.RGBA_8888, 3);
        subtitles.setOnImageAvailableListener(this::readCaption, new Handler(Looper.getMainLooper()));
        player = PlaybackSurface.attach(holder.getSurface(), subtitles.getSurface(), true);
        PlaybackSurface.spatialSubtitles(player, 1, WIDTH, HEIGHT);
        PlaybackSurface.videoOutput(player, true);
        PlaybackSurface.load(player, movie.getAbsolutePath(), 2, false);
    }

    private void readCaption(ImageReader reader) {
        int yellow = 0, cyan = 0, transparent = 0;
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
                    // The authored ASS rectangle occupies (46,27) to (90,42) on a 256x144 script canvas.
                    if (x < 90 || x > 182 || y < 52 || y > 86) throw new AssertionError("Caption is outside its authored position");
                    int red = rgba.get(offset) & 255, green = rgba.get(offset + 1) & 255, blue = rgba.get(offset + 2) & 255;
                    if (alpha > 240 && red > 230 && green > 230 && blue < 15) yellow++;
                    if (alpha > 240 && red < 15 && green > 230 && blue > 230) cyan++;
                }
            }
        }
        if (transparent < WIDTH * HEIGHT / 4 * 0.9) throw new AssertionError("Subtitle surface background is opaque");
        if (stage == 0 && yellow > 500 && cyan == 0) {
            Log.i("MMSpatialSubs", "Yellow subtitle samples: " + yellow + ", transparent: " + transparent);
            stage++;
            PlaybackSurface.pause(player, true);
            PlaybackSurface.seekTo(player, 40);
        } else if (stage == 1 && cyan > 500 && yellow == 0) {
            Log.i("MMSpatialSubs", "Paused cyan subtitle samples: " + cyan + ", transparent: " + transparent);
            stage++;
            PlaybackSurface.release(player);
            player = 0;
        } else if (stage == 2 && transparent == WIDTH * HEIGHT / 4) {
            stage++;
            Log.i("MMSpatialSubs", "Subtitle canvas cleared after release: " + transparent);
            finish();
        }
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
