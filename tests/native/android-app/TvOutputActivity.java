package dev.mediamanager.surfacetest;

import android.app.Activity;
import android.app.ActivityManager;
import android.content.res.Configuration;
import android.graphics.Bitmap;
import android.graphics.Color;
import android.media.MediaPlayer;
import android.net.Uri;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.util.Log;
import android.view.Gravity;
import android.view.KeyEvent;
import android.view.PixelCopy;
import android.view.SurfaceView;
import android.widget.FrameLayout;
import android.widget.TextView;
import android.widget.VideoView;
import dev.mediamanager.playback.PlaybackSurface;
import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

public final class TvOutputActivity extends Activity {
    private PlaybackSurface surface;
    private VideoView reference;
    private TextView overlay;
    private boolean direct;
    private JSONObject maskFixture;
    private Uri document;

    @Override public void onCreate(Bundle state) {
        super.onCreate(state);
        int mode = getResources().getConfiguration().uiMode & Configuration.UI_MODE_TYPE_MASK;
        if (mode != Configuration.UI_MODE_TYPE_TELEVISION) throw new IllegalStateException("A television is required");
        ActivityManager.MemoryInfo memory = new ActivityManager.MemoryInfo();
        getSystemService(ActivityManager.class).getMemoryInfo(memory);
        Log.i("MMTv", "Television RAM bytes " + memory.totalMem);
        FrameLayout stage = new FrameLayout(this);
        stage.setBackgroundColor(Color.BLACK);
        setContentView(stage);
        boolean pressure = getIntent().getBooleanExtra("pressure", false);
        boolean mask = getIntent().getBooleanExtra("mask", false);
        File movie = new File(getFilesDir(), mask ? "Portrait.mp4" : pressure ? "Television pressure.mp4" : "Television colors.mkv");
        try (InputStream input = getAssets().open(mask ? "tv-mask.mp4" : pressure ? "tv-pressure.mp4" : "tv-colors.mkv");
             FileOutputStream out = new FileOutputStream(movie)) {
            byte[] buffer = new byte[16384];
            int count;
            while ((count = input.read(buffer)) != -1) out.write(buffer, 0, count);
        } catch (IOException error) { throw new IllegalStateException(error); }
        if (getIntent().getBooleanExtra("systemReference", false)) {
            reference = new VideoView(this);
            stage.addView(reference, new FrameLayout.LayoutParams(-1, -1, Gravity.CENTER));
            reference.setOnPreparedListener(player -> player.setOnSeekCompleteListener(positioned -> {
                if (positioned.isPlaying() || Math.abs(positioned.getCurrentPosition() - 40_000) > 50)
                    throw new IllegalStateException("System reference did not pause at the requested frame");
                Log.i("MMTvReference", "Paused reference at 40 seconds: " + positioned.getVideoWidth() + "x" + positioned.getVideoHeight());
            }));
            reference.setOnInfoListener((player, what, extra) -> {
                if (what == MediaPlayer.MEDIA_INFO_VIDEO_RENDERING_START && reference.isPlaying()) {
                    reference.pause();
                    player.seekTo(40_000, MediaPlayer.SEEK_CLOSEST);
                }
                return false;
            });
            reference.setVideoPath(movie.getAbsolutePath());
            reference.start();
            return;
        }
        surface = new PlaybackSurface(this, true);
        stage.addView(surface, new FrameLayout.LayoutParams(-1, -1));
        overlay = new TextView(this);
        overlay.setTextColor(Color.WHITE);
        overlay.setText("MediaManager TV");
        stage.addView(overlay, new FrameLayout.LayoutParams(-2, -2, Gravity.TOP | Gravity.CENTER_HORIZONTAL));
        if (mask) {
            try (InputStream data = getAssets().open("foreground-mask-fixture.json");
                 java.util.Scanner reader = new java.util.Scanner(data, "UTF-8")) {
                maskFixture = new JSONObject(reader.useDelimiter("\\A").next());
            } catch (IOException | JSONException error) { throw new IllegalStateException(error); }
            surface.openNetwork(movie.getAbsolutePath(), movie.getName(), 1, true);
            surface.setVideoOutputMode("gpu");
        } else if (pressure) {
            document = FixtureDocuments.publish(getContentResolver(), movie, movie.getName(), "video/mp4");
            surface.openDocument(document);
        } else {
            surface.open(movie.getAbsolutePath());
            surface.setVideoOutputMode("gpu");
        }
        overlay.post(this::observe);
    }

    private void observe() {
        if (isFinishing() || isDestroyed()) return;
        try {
            JSONObject state = surface.status();
            state.put("statistics", new JSONObject(surface.statistics()));
            Log.i("MMTv", state.toString());
        } catch (JSONException error) { throw new IllegalStateException(error); }
        overlay.postDelayed(this::observe, 500);
    }

    @Override public boolean dispatchKeyEvent(KeyEvent event) {
        if (event.getKeyCode() != KeyEvent.KEYCODE_INFO) return super.dispatchKeyEvent(event);
        if (event.getAction() == KeyEvent.ACTION_UP) {
            SurfaceView source = reference == null ? (SurfaceView)surface.getChildAt(0) : reference;
            Bitmap bitmap = Bitmap.createBitmap(100, 40, Bitmap.Config.ARGB_8888);
            PixelCopy.request(source, bitmap, code -> {
                try {
                    if (code != PixelCopy.SUCCESS) {
                        Log.w("MMTvPixels", "Surface copy returned " + code);
                        return;
                    }
                    JSONArray samples = new JSONArray();
                    for (int x = 10; x < 100; x += 20) {
                        int color = bitmap.getPixel(x, 20);
                        samples.put(new JSONArray().put(Color.red(color)).put(Color.green(color)).put(Color.blue(color)));
                    }
                    Log.i("MMTvPixels", samples.toString());
                } finally { bitmap.recycle(); }
            }, new Handler(Looper.getMainLooper()));
        }
        return true;
    }

    @Override public boolean onKeyUp(int key, KeyEvent event) {
        if (surface == null) return super.onKeyUp(key, event);
        switch (key) {
            case KeyEvent.KEYCODE_A:
                try { surface.selectTrack(surface.status().getLong("trackRevision"), false, 2); }
                catch (JSONException error) { throw new IllegalStateException(error); }
                return true;
            case KeyEvent.KEYCODE_M:
                if (maskFixture == null) return super.onKeyUp(key, event);
                try {
                    long revision = surface.status().getLong("trackRevision");
                    surface.updateForegroundMask(revision, maskFixture.getJSONObject("configuration").toString());
                    surface.updateForegroundMask(revision, maskFixture.getJSONObject("scene").toString());
                } catch (JSONException error) { throw new IllegalStateException(error); }
                catch (IllegalStateException error) {
                    if (!direct) throw error;
                    Log.i("MMTv", "Direct output rejected mask configuration");
                }
                return true;
            case KeyEvent.KEYCODE_C:
                if (maskFixture == null) return super.onKeyUp(key, event);
                try { surface.updateForegroundMask(surface.status().getLong("trackRevision"), "{\"type\":\"clear\"}"); }
                catch (JSONException error) { throw new IllegalStateException(error); }
                return true;
            case KeyEvent.KEYCODE_DPAD_CENTER:
                direct = !direct;
                SurfaceView previous = (SurfaceView)surface.getChildAt(0);
                surface.setVideoOutputMode(direct ? "direct" : "gpu");
                SurfaceView replacement = (SurfaceView)surface.getChildAt(0);
                if (replacement == previous)
                    throw new AssertionError("The new decoder retained the previous output's buffer queue");
                if (replacement.getWidth() <= 0 || replacement.getHeight() <= 0 ||
                    replacement.getWidth() != previous.getWidth() || replacement.getHeight() != previous.getHeight())
                    throw new AssertionError("The replacement surface must inherit the current video bounds before the next layout");
                return true;
            case KeyEvent.KEYCODE_DPAD_UP:
                surface.setVideoOutputMode("gpu");
                return true;
            case KeyEvent.KEYCODE_DPAD_DOWN:
                surface.setVideoOutputMode("auto");
                return true;
            case KeyEvent.KEYCODE_S:
                try {
                    long revision = surface.status().getLong("trackRevision");
                    boolean enabled = new JSONObject(surface.statistics()).optInt("subtitleTrack", 0) != 0;
                    surface.selectTrack(revision, true, enabled ? 0 : 1);
                } catch (JSONException error) { throw new IllegalStateException(error); }
                return true;
            case KeyEvent.KEYCODE_DPAD_LEFT:
                surface.setPaused(true);
                surface.seek(0);
                return true;
            case KeyEvent.KEYCODE_DPAD_RIGHT:
                surface.setPaused(true);
                surface.seek(maskFixture == null ? 40 : 3);
                return true;
            case KeyEvent.KEYCODE_MEDIA_STOP:
                surface.stop();
                if (document != null) {
                    int handles = FixtureDocuments.openHandles(getContentResolver(), document);
                    if (handles != 0) throw new IllegalStateException("Retained " + handles + " television document descriptors");
                    Log.i("MMTv", "Released the television document after switching outputs");
                    getContentResolver().delete(document, null, null);
                    document = null;
                }
                return true;
            default:
                return super.onKeyUp(key, event);
        }
    }

    @Override protected void onDestroy() {
        if (surface != null) surface.close();
        if (document != null) getContentResolver().delete(document, null, null);
        if (reference != null) reference.stopPlayback();
        super.onDestroy();
    }
}
