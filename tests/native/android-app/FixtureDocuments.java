package dev.mediamanager.surfacetest;

import android.content.ContentResolver;
import android.content.ContentValues;
import android.net.Uri;
import android.os.ParcelFileDescriptor;
import android.provider.MediaStore;
import android.system.ErrnoException;
import android.system.Os;
import android.system.StructStat;
import java.io.File;
import java.io.IOException;
import java.io.OutputStream;
import java.nio.file.Files;

public final class FixtureDocuments {
    public static Uri publish(ContentResolver resolver, File source, String name, String mime) {
        ContentValues metadata = new ContentValues();
        metadata.put(MediaStore.Video.Media.DISPLAY_NAME, name);
        metadata.put(MediaStore.Video.Media.MIME_TYPE, mime);
        metadata.put(MediaStore.Video.Media.IS_PENDING, 1);
        Uri document = resolver.insert(MediaStore.Video.Media.EXTERNAL_CONTENT_URI, metadata);
        if (document == null) throw new IllegalStateException("MediaStore did not create the fixture");
        try (OutputStream output = resolver.openOutputStream(document)) {
            if (output == null) throw new IOException("MediaStore could not open the fixture");
            Files.copy(source.toPath(), output);
        } catch (IOException error) {
            resolver.delete(document, null, null);
            throw new IllegalStateException(error);
        }
        metadata.clear();
        metadata.put(MediaStore.Video.Media.IS_PENDING, 0);
        resolver.update(document, metadata, null, null);
        return document;
    }

    static int openHandles(ContentResolver resolver, Uri document) {
        try (ParcelFileDescriptor reference = resolver.openFileDescriptor(document, "r")) {
            StructStat file = Os.fstat(reference.getFileDescriptor());
            int count = 0;
            for (File entry : new File("/proc/self/fd").listFiles()) {
                if (entry.getName().equals(String.valueOf(reference.getFd()))) continue;
                try {
                    StructStat open = Os.stat(entry.getPath());
                    if (open.st_dev == file.st_dev && open.st_ino == file.st_ino) count++;
                } catch (ErrnoException error) { /* Another thread can close a descriptor during enumeration. */ }
            }
            return count;
        } catch (IOException | ErrnoException error) { throw new IllegalStateException(error); }
    }
}
