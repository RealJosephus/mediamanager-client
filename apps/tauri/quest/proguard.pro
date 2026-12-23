# javac headers and the shipped libraries define one JNI contract. Some
# entries are called only by a particular renderer or hardware capability.
-keep class dev.mediamanager.playback.QuestActivity {
    native <methods>;
    boolean startVideo(android.view.Surface, android.view.Surface, int, int);
    void stopVideo();
    boolean presentVideo(boolean);
    void recordDepth(long, long);
    boolean shouldExit(boolean);
    void prepareControls(boolean);
    int drawControls(android.view.Surface, float, float, int);
}
-keep class dev.mediamanager.playback.PlaybackSurface {
    native <methods>;
}
-keep class dev.mediamanager.playback.HeadsetLayouts {
    native <methods>;
}
-keep class dev.mediamanager.playback.QuestDepth {
    native <methods>;
}
-keep class dev.mediamanager.playback.WebStage {
    native <methods>;
}
