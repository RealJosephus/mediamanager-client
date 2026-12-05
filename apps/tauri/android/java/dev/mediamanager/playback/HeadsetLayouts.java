package dev.mediamanager.playback;

/** App-private SQLite access. The caller supplies the URI returned by Android's document picker. */
final class HeadsetLayouts {
    static { System.loadLibrary("mediamanager_android"); }
    private HeadsetLayouts() {}
    static native String read(String database, String document);
    static native void write(String database, String document, String layout);
}
