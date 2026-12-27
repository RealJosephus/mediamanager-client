package dev.mediamanager.playback;

import android.content.Context;
import android.content.SharedPreferences;
import android.security.keystore.KeyGenParameterSpec;
import android.security.keystore.KeyProperties;
import android.util.Base64;
import java.io.IOException;
import java.net.Authenticator;
import java.net.HttpURLConnection;
import java.net.InetSocketAddress;
import java.net.PasswordAuthentication;
import java.net.Proxy;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.security.KeyStore;
import java.util.Arrays;
import javax.crypto.Cipher;
import javax.crypto.KeyGenerator;
import javax.crypto.SecretKey;
import javax.crypto.spec.GCMParameterSpec;
import org.json.JSONObject;

/** JNI entry points used only by the host. No methods are exposed to page JavaScript. */
public final class NativeNetworkProxy {
    private static final String ALIAS = "dev.mediamanager.outbound";
    private static volatile Proxy route;
    private static boolean authenticated;

    private NativeNetworkProxy() {}

    private static SecretKey key(boolean create) throws Exception {
        KeyStore store = KeyStore.getInstance("AndroidKeyStore");
        store.load(null);
        SecretKey existing = (SecretKey)store.getKey(ALIAS, null);
        if (existing != null || !create) return existing;
        KeyGenerator generator = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore");
        generator.init(new KeyGenParameterSpec.Builder(ALIAS, KeyProperties.PURPOSE_ENCRYPT | KeyProperties.PURPOSE_DECRYPT)
            .setBlockModes(KeyProperties.BLOCK_MODE_GCM).setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
            .setKeySize(256).build());
        return generator.generateKey();
    }

    public static synchronized String exchange(Context context, String op, String id, String input) throws Exception {
        if ("apply".equals(op)) {
            String mode = input.isEmpty() ? "manual" : new JSONObject(input).getString("mode");
            Proxy next = "direct".equals(mode) ? Proxy.NO_PROXY : null;
            if ("manual".equals(mode)) {
                URL bridge = new URL(PlaybackSurface.networkProxyBridge());
                next = new Proxy(Proxy.Type.HTTP, new InetSocketAddress(bridge.getHost(), bridge.getPort()));
                if (!authenticated) {
                    // Android's HTTPS stack creates CONNECT itself. Never put
                    // a proxy header on the request inside that encrypted tunnel.
                    String[] access = bridge.getUserInfo().split(":", 2);
                    String realm = PlaybackSurface.networkProxyRealm();
                    Authenticator.setDefault(new Authenticator() {
                        @Override protected PasswordAuthentication getPasswordAuthentication() {
                            if (getRequestorType() != RequestorType.PROXY || getRequestingPort() != bridge.getPort()
                                || !bridge.getHost().equals(getRequestingHost()) || !realm.equals(getRequestingPrompt())) return null;
                            return new PasswordAuthentication(access[0], access[1].toCharArray());
                        }
                    });
                    authenticated = true;
                }
            }
            if (!PlaybackSurface.setNetworkProxy(input)) throw new IOException("Cannot configure the media proxy");
            route = next;
            return "";
        }

        SharedPreferences vault = context.getSharedPreferences(ALIAS, Context.MODE_PRIVATE);
        if ("remove".equals(op)) {
            if (!vault.edit().remove(id).commit()) throw new IOException("Cannot update the proxy credential");
            return "";
        }
        Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
        if ("write".equals(op)) {
            cipher.init(Cipher.ENCRYPT_MODE, key(true));
            cipher.updateAAD(id.getBytes(StandardCharsets.UTF_8));
            byte[] encrypted = cipher.doFinal(input.getBytes(StandardCharsets.UTF_8));
            byte[] nonce = cipher.getIV();
            if (nonce.length != 12) throw new IOException("Invalid proxy credential nonce");
            byte[] data = Arrays.copyOf(nonce, nonce.length + encrypted.length);
            System.arraycopy(encrypted, 0, data, nonce.length, encrypted.length);
            if (!vault.edit().putString(id, Base64.encodeToString(data, Base64.NO_WRAP)).commit())
                throw new IOException("Cannot store the proxy credential");
            return "";
        }
        if (!"read".equals(op)) throw new IOException("Unknown proxy operation");
        byte[] data = Base64.decode(vault.getString(id, ""), Base64.NO_WRAP);
        if (data.length < 28) throw new IOException("Missing proxy credential");
        cipher.init(Cipher.DECRYPT_MODE, key(false), new GCMParameterSpec(128, data, 0, 12));
        cipher.updateAAD(id.getBytes(StandardCharsets.UTF_8));
        return new String(cipher.doFinal(data, 12, data.length - 12), StandardCharsets.UTF_8);
    }

    public static HttpURLConnection connect(URL url) throws IOException {
        Proxy proxy = route;
        return (HttpURLConnection)(proxy == null ? url.openConnection() : url.openConnection(proxy));
    }
}
