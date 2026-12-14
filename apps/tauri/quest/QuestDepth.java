package dev.mediamanager.playback;

import android.content.res.AssetManager;
import android.view.Surface;

/** Loaded only for an explicitly selected depth session. All video and depth buffers stay native. */
final class QuestDepth {
    static { System.loadLibrary("mediamanager_depth"); }
    static native long openModel(String graph, String weights, String input, String output, int width, int height,
                                 AssetManager assets, String preprocess, int colorStandard, int colorRange);
    static native void closeModel(long model);
    static native long openRenderer(long model, AssetManager assets, String scene, String normalize, String dibr,
                                    Surface target, int width, int height, int periodUs, float strength, boolean compositor);
    static native Surface inputSurface(long renderer);
    static native boolean present(long renderer, boolean depthActive);
    static native String diagnostics(long renderer);
    static native void closeRenderer(long renderer);
}
