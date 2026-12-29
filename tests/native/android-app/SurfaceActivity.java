package dev.mediamanager.surfacetest;

import android.app.Activity;
import android.content.Intent;
import android.graphics.Color;
import android.net.Uri;
import android.os.Bundle;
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
import java.nio.charset.StandardCharsets;
import org.json.JSONException;
import org.json.JSONObject;

/** Exercises the production JNI surface underneath a separate, transparent system WebView. */
public final class SurfaceActivity extends Activity {
    private FrameLayout stage;
    private PlaybackSurface surface;
    private WebView controls;
    private Uri document;
    private boolean firstEvent = true;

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
        document = FixtureDocuments.publish(getContentResolver(), movie, "MediaManager surface fixture.mkv", "video/x-matroska");
        if (getIntent().getBooleanExtra("headset", false)) {
            Intent headset = new Intent(this, dev.mediamanager.playback.QuestActivity.class).setData(document)
                .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
                .putExtra("position", 40.0).putExtra("paused", true).putExtra("width", 256).putExtra("height", 144);
            startActivityForResult(headset, 7);
            return;
        }
        report("Started surface test");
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
            + button("Recreate") + button("End") + button("Stop") + button("Close") + "</nav><script>"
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

    private void report(String event) {
        try (FileOutputStream output = openFileOutput("surface-events.txt", firstEvent ? MODE_PRIVATE : MODE_APPEND)) {
            output.write((event + "\n").getBytes(StandardCharsets.UTF_8));
            firstEvent = false;
        } catch (IOException error) { throw new IllegalStateException(error); }
        Log.i("MMSurface", event);
    }

    private void apply(String name) {
        Log.i("MMControls", "Activated " + name);
        switch (name) {
            case "Pause": surface.setPaused(true); break;
            case "Resize":
                surface.setLayoutParams(new FrameLayout.LayoutParams(stage.getWidth() / 2, stage.getHeight() / 2, Gravity.CENTER));
                break;
            case "Document":
                surface.setDocumentLabel("Unnamed file");
                surface.openDocument(document);
                if (!"Unnamed file".equals(status().optString("title"))) throw new IllegalStateException("Missing document label");
                surface.setDocumentLabel("Local file");
                if (!"Local file".equals(status().optString("title"))) throw new IllegalStateException("Stale document label");
                surface.openDocument(document);
                observeDocument(0, false);
                return;
            case "Seek": surface.seek(40); break;
            case "End":
                long playing = status().optLong("trackRevision");
                if (!surface.seekTrack(playing, 59)) throw new AssertionError("Could not seek to the final second");
                surface.setPaused(false);
                detachAfterEnd(playing, 0);
                return;
            case "Stop":
                surface.stop();
                JSONObject empty = status();
                if (finalClock() != null || !empty.isNull("title") || empty.optBoolean("timeAvailable", true)
                        || empty.optDouble("time") != 0 || empty.optDouble("duration") != 0
                        || !empty.optBoolean("paused") || empty.optBoolean("ended") || FixtureDocuments.openHandles(getContentResolver(), document) != 0)
                    throw new IllegalStateException("Stopping did not clear the transport and descriptor: " + empty);
                report("Stopped document " + empty);
                return;
            case "Recreate":
                long revision = status().optLong("trackRevision");
                surface.setPlaybackLevel(revision, "rate", 1.25);
                checkLevels();
                surface.setTrackDelay(revision, false, 12.5);
                surface.setTrackDelay(revision, true, -125);
                checkDelays(12500, -125000);
                FrameLayout.LayoutParams size = (FrameLayout.LayoutParams) surface.getLayoutParams();
                stage.removeView(surface);
                stage.post(() -> {
                    JSONObject detached = finalClock();
                    if (status().optLong("trackRevision") != 0 || detached == null || detached.optLong("trackRevision") != revision
                            || !detached.optBoolean("paused") || detached.optBoolean("ended")
                            || !(Math.abs(detached.optDouble("time") - 40) < 0.3)
                            || !(Math.abs(detached.optDouble("duration") - 60) < 0.2))
                        throw new AssertionError("Lost the detached document's clock: " + detached);
                    // A seek queued while SurfaceView is absent will be used
                    // on recreation. No decoder has reached that target yet.
                    surface.seek(8);
                    JSONObject pending = status(), confirmed = finalClock();
                    if (pending.optBoolean("timeAvailable", true) || pending.optDouble("time") != detached.optDouble("time")
                            || confirmed == null || confirmed.optDouble("time") != detached.optDouble("time")
                            || surface.currentTime() != 8)
                        throw new AssertionError("Reported an unconfirmed seek on the retired surface: " + pending + " " + confirmed);
                    surface.seek(40);
                    stage.addView(surface, 0, size);
                    observeRestoredSurface(0);
                });
                break;
            case "Close":
                surface.close();
                stage.removeView(surface);
                if (FixtureDocuments.openHandles(getContentResolver(), document) != 0) throw new IllegalStateException("The selected document descriptor was retained");
                report("Released the MediaStore document");
                getContentResolver().delete(document, null, null);
                document = null;
                report("Closed the video surface");
                return;
            default: throw new IllegalArgumentException(name);
        }
        report(name + " at " + surface.currentTime() + " seconds " + surface.statistics());
    }

    private void observeDocument(int attempts, boolean replay) {
        stage.postDelayed(() -> {
            JSONObject state = status();
            if (state.optBoolean("timeAvailable") && state.optDouble("time") > 0.1 && state.optDouble("time") < 30 && Math.abs(state.optDouble("duration") - 60) < 0.2
                    && "MediaManager surface fixture.mkv".equals(state.optString("title"))
                    && !state.optBoolean("paused") && !state.optBoolean("ended")
                    && surface.statistics().contains("ffv1") && FixtureDocuments.openHandles(getContentResolver(), document) > 0) {
                if (replay) {
                    checkLevels();
                    checkDelays(12500, -125000);
                } else checkDelays(0, 0);
                report("Playing from a MediaStore descriptor " + state);
            } else if (attempts < 80) observeDocument(attempts + 1, replay);
            else report("Document did not start " + state + " " + surface.statistics()
                + " handles=" + FixtureDocuments.openHandles(getContentResolver(), document));
        }, 150);
    }

    private JSONObject status() {
        try { return surface.status(); }
        catch (JSONException error) { throw new IllegalStateException(error); }
    }

    private JSONObject finalClock() {
        try { return surface.finalClock(); }
        catch (JSONException error) { throw new IllegalStateException(error); }
    }

    private void checkLevels() {
        JSONObject snapshot = status();
        if (Math.abs(snapshot.optDouble("displayAspect", 0) - 16.0 / 9) > .001)
            throw new AssertionError("Unexpected video orientation " + snapshot);
        JSONObject levels = snapshot.optJSONObject("levels");
        if (levels == null || levels.optDouble("rate") != 1.25 || levels.has("volume") || levels.has("muted"))
            throw new AssertionError("Unexpected levels on a video-only surface " + levels);
    }

    private void checkDelays(long audio, long subtitle) {
        try {
            JSONObject info = new JSONObject(surface.statistics());
            if (info.getLong("audioDelayUs") != audio || info.getLong("subtitleDelayUs") != subtitle)
                throw new AssertionError("Unexpected restored track offsets " + info);
        } catch (JSONException error) { throw new IllegalStateException(error); }
    }

    private void observeRestoredSurface(int attempts) {
        stage.postDelayed(() -> {
            double position = surface.currentTime();
            if (position >= 39.9 && position < 40.2 && surface.statistics().contains("gpu-next")) {
                stage.postDelayed(() -> {
                    if (status().optBoolean("paused") && Math.abs(position - surface.currentTime()) < 0.02) {
                        checkLevels();
                        checkDelays(12500, -125000);
                        report("Restored paused at " + position + " seconds " + surface.statistics());
                    }
                }, 650);
            } else if (attempts < 80) observeRestoredSurface(attempts + 1);
        }, 150);
    }

    private void detachAfterEnd(long revision, int attempts) {
        stage.postDelayed(() -> {
            // Deliberately do not poll status() or finalClock() after
            // starting playback. Only the Surface callback can observe EOF.
            if (surface.currentTime() < 59.6) {
                if (attempts > 64) throw new AssertionError("The document did not reach the last frames");
                detachAfterEnd(revision, attempts + 1);
                return;
            }
            stage.postDelayed(() -> {
                FrameLayout.LayoutParams size = (FrameLayout.LayoutParams) surface.getLayoutParams();
                stage.removeView(surface);
                stage.post(() -> {
                    JSONObject clock = finalClock();
                    if (clock == null || clock.optLong("trackRevision") != revision || !clock.optBoolean("ended")
                            || !(clock.optDouble("time") >= 59.6) || !(Math.abs(clock.optDouble("duration") - 60) < .2))
                        throw new AssertionError("Lost EOF on surface destruction: " + clock);
                    report("Detached completed document " + clock);
                    stage.addView(surface, 0, size);
                    replayAfterEnd(revision, 0);
                });
            }, 1200);
        }, 150);
    }

    private void replayAfterEnd(long previous, int attempts) {
        stage.postDelayed(() -> {
            JSONObject state = status();
            long revision = state.optLong("trackRevision");
            if (revision == 0 || state.optBoolean("buffering")) {
                if (attempts > 64) throw new AssertionError("No replacement surface " + state);
                replayAfterEnd(previous, attempts + 1);
                return;
            }
            if (revision == previous || !state.optBoolean("ended") || !(state.optDouble("time") >= 59.6)
                    || surface.seekTrack(previous, 20) || !surface.seekTrack(revision, 0))
                throw new AssertionError("Invalid completed document after recreation: " + state);
            surface.setPaused(false);
            observeDocument(0, true);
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
