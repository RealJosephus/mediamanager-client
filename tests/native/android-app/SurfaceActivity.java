package dev.mediamanager.surfacetest;

import android.app.Activity;
import android.content.ContentValues;
import android.content.Intent;
import android.graphics.Color;
import android.net.Uri;
import android.os.Bundle;
import android.os.ParcelFileDescriptor;
import android.provider.MediaStore;
import android.system.ErrnoException;
import android.system.Os;
import android.system.StructStat;
import android.util.Log;
import android.view.Gravity;
import android.view.View;
import android.webkit.JavascriptInterface;
import android.webkit.WebView;
import android.widget.FrameLayout;
import dev.mediamanager.playback.PlaybackSurface;
import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import org.json.JSONException;
import org.json.JSONObject;

/** Exercises the production JNI surface underneath a separate, transparent system WebView. */
public final class SurfaceActivity extends Activity {
    private FrameLayout stage;
    private PlaybackSurface surface;
    private WebView controls;
    private Uri document;

    @Override public void onCreate(Bundle state) {
        super.onCreate(state);
        getWindow().getDecorView().setSystemUiVisibility(View.SYSTEM_UI_FLAG_FULLSCREEN
            | View.SYSTEM_UI_FLAG_HIDE_NAVIGATION | View.SYSTEM_UI_FLAG_IMMERSIVE_STICKY);
        File movie = new File(getFilesDir(), "Colors.mkv");
        try (InputStream input = getAssets().open("colors.mkv"); FileOutputStream out = new FileOutputStream(movie)) {
            byte[] buffer = new byte[16384];
            int count;
            while ((count = input.read(buffer)) != -1) out.write(buffer, 0, count);
        } catch (IOException e) { throw new IllegalStateException(e); }
        ContentValues metadata = new ContentValues();
        metadata.put(MediaStore.Video.Media.DISPLAY_NAME, "MediaManager surface fixture.mkv");
        metadata.put(MediaStore.Video.Media.MIME_TYPE, "video/x-matroska");
        metadata.put(MediaStore.Video.Media.IS_PENDING, 1);
        document = getContentResolver().insert(MediaStore.Video.Media.EXTERNAL_CONTENT_URI, metadata);
        if (document == null) throw new IllegalStateException("MediaStore did not create the fixture");
        try (InputStream input = getAssets().open("colors.mkv"); OutputStream output = getContentResolver().openOutputStream(document)) {
            byte[] buffer = new byte[16384];
            int count;
            while ((count = input.read(buffer)) != -1) output.write(buffer, 0, count);
        } catch (IOException e) { throw new IllegalStateException(e); }
        metadata.clear(); metadata.put(MediaStore.Video.Media.IS_PENDING, 0);
        getContentResolver().update(document, metadata, null, null);
        if (getIntent().getBooleanExtra("headset", false)) {
            Intent headset = new Intent(this, dev.mediamanager.playback.QuestActivity.class).setData(document)
                .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
                .putExtra("position", 40.0).putExtra("paused", true).putExtra("width", 256).putExtra("height", 144);
            startActivityForResult(headset, 7);
            return;
        }
        stage = new FrameLayout(this);
        stage.setBackgroundColor(Color.BLACK);
        surface = new PlaybackSurface(this, true);
        stage.addView(surface, new FrameLayout.LayoutParams(-1, -1, Gravity.CENTER));
        surface.open(movie.getAbsolutePath());
        controls = new WebView(this);
        controls.setBackgroundColor(Color.TRANSPARENT);
        controls.getSettings().setJavaScriptEnabled(true);
        controls.addJavascriptInterface(new Controls(), "transport");
        stage.addView(controls, new FrameLayout.LayoutParams(-1, -1));
        setContentView(stage);
        controls.loadDataWithBaseURL(null, "<meta name='viewport' content='width=device-width, initial-scale=1'>"
            + "<style>body{margin:0}nav{display:flex;position:fixed;bottom:0;width:100%;height:64px}"
            + "button{flex:1;min-width:0;padding:0}</style><nav>" + button("Document") + button("Pause") + button("Resize") + button("Seek")
            + button("Recreate") + button("Stop") + button("Close") + "</nav><script>"
            + "function layout(){const buttons={};for(const b of document.querySelectorAll('button')){"
            + "const r=b.getBoundingClientRect();buttons[b.textContent]=[(r.left+r.width/2)/innerWidth,(r.top+r.height/2)/innerHeight]}"
            + "transport.layout(JSON.stringify(buttons))}addEventListener('resize',()=>requestAnimationFrame(layout));"
            + "requestAnimationFrame(layout)</script>", "text/html", "UTF-8", null);
    }

    private static String button(String name) {
        return "<button onclick=\"transport.act('" + name + "')\">" + name + "</button>";
    }

    public final class Controls {
        @JavascriptInterface public void act(String name) { runOnUiThread(() -> apply(name)); }
        @JavascriptInterface public void layout(String buttons) {
            runOnUiThread(() -> {
                int[] origin = new int[2];
                controls.getLocationOnScreen(origin);
                Log.i("MMControls", origin[0] + " " + origin[1] + " " + controls.getWidth() + " "
                    + controls.getHeight() + " " + buttons);
            });
        }
    }

    private void apply(String name) {
        Log.i("MMControls", "Activated " + name);
        switch (name) {
            case "Pause": surface.setPaused(true); break;
            case "Resize":
                surface.setLayoutParams(new FrameLayout.LayoutParams(stage.getWidth() / 2, stage.getHeight() / 2, Gravity.CENTER));
                break;
            case "Document":
                surface.openDocument(document);
                surface.openDocument(document);
                observeDocument(0);
                return;
            case "Seek": surface.seek(40); break;
            case "Stop":
                surface.stop();
                JSONObject empty = status();
                if (!empty.isNull("title") || empty.optDouble("time") != 0 || empty.optDouble("duration") != 0
                        || !empty.optBoolean("paused") || empty.optBoolean("ended") || documentHandles() != 0)
                    throw new IllegalStateException("Stopping did not clear the transport and descriptor: " + empty);
                Log.i("MMSurface", "Stopped document " + empty);
                return;
            case "Recreate":
                FrameLayout.LayoutParams size = (FrameLayout.LayoutParams) surface.getLayoutParams();
                stage.removeView(surface);
                stage.post(() -> {
                    stage.addView(surface, 0, size);
                    observeRestoredSurface(0);
                });
                break;
            case "Close":
                surface.close();
                stage.removeView(surface);
                if (documentHandles() != 0) throw new IllegalStateException("The selected document descriptor was retained");
                Log.i("MMSurface", "Released the MediaStore document");
                getContentResolver().delete(document, null, null);
                document = null;
                Log.i("MMSurface", "Closed the video surface");
                return;
            default: throw new IllegalArgumentException(name);
        }
        Log.i("MMSurface", name + " at " + surface.currentTime() + " seconds " + surface.statistics());
    }

    private int documentHandles() {
        try (ParcelFileDescriptor reference = getContentResolver().openFileDescriptor(document, "r")) {
            StructStat file = Os.fstat(reference.getFileDescriptor());
            int count = 0;
            for (File entry : new File("/proc/self/fd").listFiles()) {
                if (entry.getName().equals(String.valueOf(reference.getFd()))) continue;
                try {
                    StructStat open = Os.stat(entry.getPath());
                    if (open.st_dev == file.st_dev && open.st_ino == file.st_ino) count++;
                } catch (ErrnoException ignored) { /* A temporary descriptor may have closed during enumeration. */ }
            }
            return count;
        } catch (IOException | ErrnoException e) { throw new IllegalStateException(e); }
    }

    private void observeDocument(int attempts) {
        stage.postDelayed(() -> {
            JSONObject state = status();
            if (state.optDouble("time") > 0.1 && Math.abs(state.optDouble("duration") - 60) < 0.2
                    && "MediaManager surface fixture.mkv".equals(state.optString("title"))
                    && !state.optBoolean("paused") && !state.optBoolean("ended")
                    && surface.statistics().contains("ffv1") && documentHandles() > 0)
                Log.i("MMSurface", "Playing from a MediaStore descriptor " + state);
            else if (attempts < 80) observeDocument(attempts + 1);
        }, 150);
    }

    private JSONObject status() {
        try { return surface.status(); }
        catch (JSONException error) { throw new IllegalStateException(error); }
    }

    private void observeRestoredSurface(int attempts) {
        stage.postDelayed(() -> {
            double position = surface.currentTime();
            if (position >= 39.9 && position < 40.2 && surface.statistics().contains("gpu-next")) {
                stage.postDelayed(() -> {
                    if (status().optBoolean("paused") && Math.abs(position - surface.currentTime()) < 0.02) {
                        Log.i("MMSurface", "Restored paused at " + position + " seconds " + surface.statistics());
                    }
                }, 650);
            } else if (attempts < 80) observeRestoredSurface(attempts + 1);
        }, 150);
    }

    @Override protected void onActivityResult(int request, int result, Intent data) {
        super.onActivityResult(request, result, data);
        if (request != 7) return;
        if (result != RESULT_OK || data == null || !document.equals(data.getData()) ||
            data.getDoubleExtra("position", -1) != 40.0 || !data.getBooleanExtra("paused", false)) {
            throw new IllegalStateException("The immersive activity did not return the paused document");
        }
        Log.i("MMHeadsetResult", "Paused document returned at 40 seconds: " + data.getStringExtra("error"));
        finish();
    }

    @Override protected void onDestroy() {
        if (surface != null) surface.close();
        if (document != null) getContentResolver().delete(document, null, null);
        if (controls != null) {
            stage.removeView(controls);
            controls.destroy();
        }
        super.onDestroy();
    }
}
