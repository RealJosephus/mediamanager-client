package dev.mediamanager.playback;

import android.content.Context;
import android.util.AtomicFile;
import android.util.Base64;
import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.security.GeneralSecurityException;
import java.security.KeyStore;
import java.security.cert.Certificate;
import java.util.Enumeration;

final class PlaybackTrust {
    private static File current;

    static synchronized String systemRoots(Context context) {
        if (current != null && current.isFile()) return current.getPath();
        File path = new File(context.getCacheDir(), "playback-system-roots.pem");
        AtomicFile bundle = new AtomicFile(path);
        FileOutputStream output = null;
        try {
            KeyStore store = KeyStore.getInstance("AndroidCAStore");
            store.load(null);
            output = bundle.startWrite();
            int certificates = 0;
            Enumeration<String> aliases = store.aliases();
            while (aliases.hasMoreElements()) {
                String alias = aliases.nextElement();
                if (!alias.startsWith("system:")) continue;
                Certificate certificate = store.getCertificate(alias);
                if (certificate == null) continue;
                output.write("-----BEGIN CERTIFICATE-----\n".getBytes(StandardCharsets.US_ASCII));
                output.write(Base64.encode(certificate.getEncoded(), Base64.DEFAULT));
                output.write("-----END CERTIFICATE-----\n".getBytes(StandardCharsets.US_ASCII));
                certificates++;
            }
            if (certificates == 0) throw new IOException("Android returned no system certificates");
            bundle.finishWrite(output);
            current = path;
            return path.getPath();
        } catch (IOException | GeneralSecurityException error) {
            if (output != null) bundle.failWrite(output);
            throw new IllegalStateException("Cannot load the Android system certificates", error);
        }
    }
}
