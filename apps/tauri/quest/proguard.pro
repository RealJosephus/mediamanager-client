-keepclassmembers class dev.mediamanager.playback.QuestActivity {
    boolean startVideo(android.view.Surface, android.view.Surface, int, int);
    void stopVideo();
    boolean presentVideo(boolean);
    void recordDepth(long, long);
    boolean shouldExit(boolean);
    void prepareControls(boolean);
    int drawControls(android.view.Surface, float, float, int);
}
-keep class dev.mediamanager.playback.WebStage {
    native <methods>;
}
