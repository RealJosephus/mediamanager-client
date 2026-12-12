package dev.mediamanager.playback;

import android.app.Activity;
import android.os.Bundle;
import android.os.Process;
import android.util.Log;
import org.json.JSONObject;

public final class LayoutActivity extends Activity {
    @Override public void onCreate(Bundle state) {
        super.onCreate(state);
        new Thread(() -> {
            try { exercise(); runOnUiThread(this::finish); }
            catch (Exception error) { throw new IllegalStateException(error); }
        }, "Headset layout database test").start();
    }

    private void exercise() throws Exception {
        String database = getDatabasePath("mediamanager.sqlite3").getAbsolutePath();
        String left = "content://first/document/Movies%2FCliffs.mp4", right = "content://second/document/Movies%2FCliffs.mp4";
        int writer = getIntent().getIntExtra("writer", 0);
        JSONObject lens = new JSONObject().put("projection", "fisheye").put("packing", "half-sbs")
            .put("swapEyes", true).put("lensDegrees", 205).put("lensModel", "vrca220").put("convergenceDegrees", -1.5);
        if (writer == 0) {
            QuestStreamLeaseCheck.run();
            HeadsetLayouts.write(database, left, lens.toString());
            lens.put("projection", "eac");
            lens.remove("lensDegrees");
            lens.remove("lensModel");
            HeadsetLayouts.write(database, right, lens.toString());
            Log.i("MMLayouts", "Wrote movie layouts in process " + Process.myPid());
            return;
        }
        if (writer == Process.myPid()) throw new AssertionError("The writer process still owns the database");
        JSONObject restored = new JSONObject(HeadsetLayouts.read(database, left));
        if (!"fisheye".equals(restored.getString("projection")) || restored.getInt("lensDegrees") != 205
                || !"vrca220".equals(restored.getString("lensModel"))
            || !restored.getBoolean("swapEyes") || restored.getDouble("convergenceDegrees") != -1.5)
            throw new AssertionError(restored);
        try {
            HeadsetLayouts.write(database, left, lens.put("lensDegrees", 221).toString());
            throw new AssertionError("An invalid field of view replaced the movie layout");
        } catch (IllegalStateException expected) { }
        if (new JSONObject(HeadsetLayouts.read(database, left)).getInt("lensDegrees") != 205) throw new AssertionError("Lost valid layout");
        HeadsetLayouts.write(database, left, "null");
        if (!"null".equals(HeadsetLayouts.read(database, left))) throw new AssertionError("The forgotten layout is still present");
        JSONObject other = new JSONObject(HeadsetLayouts.read(database, right));
        if (!"eac".equals(other.getString("projection")) || other.has("lensDegrees")) throw new AssertionError(other);
        HeadsetLayouts.write(database, right, "null");
        Log.i("MMLayouts", "Restored two separate documents after process " + writer + " became " + Process.myPid());
    }
}
