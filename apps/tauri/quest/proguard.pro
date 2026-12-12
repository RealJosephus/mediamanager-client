-keepclassmembers class dev.mediamanager.playback.QuestActivity {
    boolean startVideo(android.view.Surface, android.view.Surface, int, int);
    void stopVideo();
    boolean presentVideo(boolean);
    void recordDepth(long, long);
    boolean shouldExit(boolean);
}
-keep class dev.mediamanager.playback.WebStage {
    native <methods>;
}
