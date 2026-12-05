package dev.mediamanager.surfacetest;

import android.app.Activity;
import android.app.ActivityManager;
import android.content.res.Configuration;
import android.graphics.Color;
import android.os.Bundle;
import android.util.Log;
import android.view.Gravity;
import android.view.KeyEvent;
import android.widget.FrameLayout;
import android.widget.TextView;
import dev.mediamanager.playback.PlaybackSurface;
import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import org.json.JSONException;
import org.json.JSONObject;

public final class TvOutputActivity extends Activity {
    private PlaybackSurface surface;
    private TextView overlay;
    private boolean direct;

    @Override public void onCreate(Bundle state) {
        super.onCreate(state);
        int mode = getResources().getConfiguration().uiMode & Configuration.UI_MODE_TYPE_MASK;
        if (mode != Configuration.UI_MODE_TYPE_TELEVISION) throw new IllegalStateException("A television is required");
        ActivityManager.MemoryInfo memory = new ActivityManager.MemoryInfo();
        getSystemService(ActivityManager.class).getMemoryInfo(memory);
        Log.i("MMTv", "Television RAM bytes " + memory.totalMem);
        FrameLayout stage = new FrameLayout(this);
        stage.setBackgroundColor(Color.BLACK);
        surface = new PlaybackSurface(this, true);
        stage.addView(surface, new FrameLayout.LayoutParams(-1, -1));
        overlay = new TextView(this);
        overlay.setTextColor(Color.WHITE);
        overlay.setText("MediaManager TV");
        stage.addView(overlay, new FrameLayout.LayoutParams(-2, -2, Gravity.TOP | Gravity.CENTER_HORIZONTAL));
        setContentView(stage);
        boolean pressure = getIntent().getBooleanExtra("pressure", false);
        File movie = new File(getFilesDir(), pressure ? "Television pressure.mp4" : "Television colors.mkv");
        try (InputStream input = getAssets().open(pressure ? "tv-pressure.mp4" : "tv-colors.mkv");
             FileOutputStream out = new FileOutputStream(movie)) {
            byte[] buffer = new byte[16384];
            int count;
            while ((count = input.read(buffer)) != -1) out.write(buffer, 0, count);
        } catch (IOException error) { throw new IllegalStateException(error); }
        surface.open(movie.getAbsolutePath());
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

    @Override public boolean onKeyUp(int key, KeyEvent event) {
        switch (key) {
            case KeyEvent.KEYCODE_DPAD_CENTER:
                direct = !direct;
                surface.setDirectVideoOutput(direct);
                return true;
            case KeyEvent.KEYCODE_DPAD_RIGHT:
                surface.setPaused(true);
                surface.seek(40);
                return true;
            case KeyEvent.KEYCODE_MEDIA_STOP:
                surface.stop();
                return true;
            default:
                return super.onKeyUp(key, event);
        }
    }

    @Override protected void onDestroy() {
        surface.close();
        super.onDestroy();
    }
}
