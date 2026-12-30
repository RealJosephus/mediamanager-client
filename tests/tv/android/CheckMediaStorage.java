package dev.mediamanager.tv.fixtures;

import android.app.Activity;
import android.app.Instrumentation;
import android.os.Bundle;
import java.io.File;
import java.io.FileInputStream;
import java.io.IOException;
import java.io.InputStream;
import java.security.MessageDigest;

/** Read the release app's files without starting its gallery or repairing any downloads. */
public final class CheckMediaStorage extends Instrumentation {
    private String phase;

    @Override public void onCreate(Bundle arguments) {
        super.onCreate(arguments);
        phase = arguments.getString("phase");
        start();
    }

    @Override public void onStart() {
        Bundle result = new Bundle();
        try {
            if (!"before".equals(phase) && !"after".equals(phase)) throw new IOException("Missing cache phase");
            checkCache("photos", 256);
            checkCache("videos", 2);
            checkDownload();
            result.putString("stream", "Verified media " + phase + " cache eviction");
            finish(Activity.RESULT_OK, result);
        } catch (Exception error) {
            result.putString("stream", error.toString());
            finish(Activity.RESULT_CANCELED, result);
        }
    }

    private void checkCache(String kind, int expected) throws IOException {
        File directory = new File(getTargetContext().getCacheDir(), "mediamanager-" + kind);
        if ("after".equals(phase)) {
            if (directory.exists() && children(directory).length != 0) throw new IOException("Retained cached " + kind);
            return;
        }
        String[] names = getContext().getAssets().list(kind);
        if (names == null || names.length != expected) throw new IOException("Missing packaged " + kind);
        for (String name : names) {
            File file = new File(directory, name);
            if (!file.isFile() || file.length() == 0) throw new IOException("Missing cached " + name);
        }
    }

    private static File[] children(File directory) throws IOException {
        File[] files = directory.listFiles();
        if (files == null) throw new IOException("Cannot inspect media directory");
        return files;
    }

    private void checkDownload() throws Exception {
        File root = new File(getTargetContext().getFilesDir(), "mediamanager-offline");
        int count = 0;
        for (File slot : children(root)) {
            for (File file : children(slot)) {
                if (!file.getName().endsWith(".media")) continue;
                count++;
                try (InputStream source = getContext().getAssets().open("videos/Television colors.mkv");
                     InputStream saved = new FileInputStream(file)) {
                    if (!MessageDigest.isEqual(digest(source), digest(saved))) throw new IOException("Changed offline movie");
                }
            }
        }
        if (count != 1) throw new IOException("Expected one private movie, found " + count);
    }

    private static byte[] digest(InputStream input) throws Exception {
        MessageDigest hash = MessageDigest.getInstance("SHA-256");
        byte[] buffer = new byte[8192];
        int length;
        while ((length = input.read(buffer)) != -1) hash.update(buffer, 0, length);
        return hash.digest();
    }
}
