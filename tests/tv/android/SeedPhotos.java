package dev.mediamanager.tv.fixtures;

import android.app.Activity;
import android.app.Instrumentation;
import android.os.Bundle;
import java.io.File;
import java.io.FileOutputStream;
import java.io.InputStream;

public final class SeedPhotos extends Instrumentation {
    @Override public void onCreate(Bundle arguments) {
        super.onCreate(arguments);
        start();
    }

    @Override public void onStart() {
        Bundle result = new Bundle();
        try {
            copyFixtures("photos", 256);
            copyFixtures("videos", 2);
            result.putString("stream", "Seeded 256 photos and one video");
            finish(Activity.RESULT_OK, result);
        } catch (Exception error) {
            result.putString("stream", error.toString());
            finish(Activity.RESULT_CANCELED, result);
        }
    }

    private void copyFixtures(String kind, int expected) throws java.io.IOException {
        File dir = new File(getTargetContext().getCacheDir(), "mediamanager-" + kind);
        if (!dir.mkdirs() && !dir.isDirectory()) throw new java.io.IOException("Cannot create the fixture directory");
        String[] files = getContext().getAssets().list(kind);
        if (files == null || files.length != expected) throw new java.io.IOException("Missing fixtures for " + kind);
        byte[] buffer = new byte[8192];
        for (String name : files) {
            try (InputStream input = getContext().getAssets().open(kind + "/" + name);
                 FileOutputStream output = new FileOutputStream(new File(dir, name))) {
                int count;
                while ((count = input.read(buffer)) != -1) output.write(buffer, 0, count);
            }
        }
    }
}
