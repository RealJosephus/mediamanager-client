package dev.mediamanager.playback;

import android.content.Context;
import android.content.res.Configuration;
import android.database.Cursor;
import android.graphics.PixelFormat;
import android.net.ConnectivityManager;
import android.net.NetworkCapabilities;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.CancellationSignal;
import android.os.Handler;
import android.os.Looper;
import android.os.ParcelFileDescriptor;
import android.os.SystemClock;
import android.provider.OpenableColumns;
import android.view.Display;
import android.view.Surface;
import android.view.SurfaceHolder;
import android.view.SurfaceView;
import android.widget.FrameLayout;
import java.io.File;
import java.io.IOException;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import org.json.JSONException;
import org.json.JSONObject;

/** Place this view below the transparent WebView. Surface destruction joins the native renderer. */
public final class PlaybackSurface extends FrameLayout implements SurfaceHolder.Callback, AutoCloseable {
    public static String qualityNetwork(Context context) {
        try {
            ConnectivityManager manager = (ConnectivityManager) context.getSystemService(Context.CONNECTIVITY_SERVICE);
            if (manager == null || Build.VERSION.SDK_INT < 23) return "unknown";
            NetworkCapabilities capabilities = manager.getNetworkCapabilities(manager.getActiveNetwork());
            if (capabilities == null) return "unknown";
            if (manager.isActiveNetworkMetered() || capabilities.hasTransport(NetworkCapabilities.TRANSPORT_CELLULAR))
                return "metered";
            return "standard";
        } catch (SecurityException unavailable) {
            return "unknown";
        }
    }

    static { System.loadLibrary("mediamanager_android"); }

    /** Host-only routes. The bridge URL contains a process-local access token. */
    public static native boolean setNetworkProxy(String settings);
    public static native String networkProxyBridge();
    public static native String networkProxyRealm();
    public static native String networkProxyMode();
    private final boolean allowSoftwareGpu;
    private final String shaderTier;
    private boolean protectedSource;
    private String mediaReferrer = "";
    private String sourcePluginId = "";
    private String localRecovery = "";
    private SurfaceView picture;
    private final SurfaceView subtitleLayer;
    private long player;
    private AndroidAudioRoute audioRoute;
    private String source;
    private static final class QueuedMusic {
        final long from;
        final String url, pluginId;

        QueuedMusic(long from, String url, String pluginId) {
            this.from = from;
            this.url = url;
            this.pluginId = pluginId;
        }
    }
    private QueuedMusic queuedMusic;
    private long resumedMusicFrom;
    private String certificateAuthorities;
    private Uri document;
    private ParcelFileDescriptor descriptor;
    private CancellationSignal opening;
    private final ExecutorService reader = Executors.newFixedThreadPool(2);
    private final Handler main = new Handler(Looper.getMainLooper());
    private final TvVideoOutputPolicy tvOutput;
    private final Runnable sampleTvOutput = this::checkTvOutput;
    private TvSurfaceColorCheck colorCheck;
    private String outputNotice;
    private String documentError;
    private String title;
    private String documentLabel = "MediaManager";
    // Surface recreation should repeat an accepted seek, but a Stop or
    // lease expiry must only publish a position the decoder reached.
    private double resumeTime, confirmedTime;
    private long resumeRevision;
    private double resumeDuration;
    private boolean resumeEnded;
    private double audioDelayMs, subtitleDelayMs;
    private double playbackRate = 1, volume = 100;
    private boolean muted;

    Bundle playbackLevels() {
        Bundle result = new Bundle();
        result.putDouble("rate", playbackRate);
        result.putDouble("volume", volume);
        result.putBoolean("muted", muted);
        return result;
    }

    private void restoreLevels(Bundle levels) {
        playbackRate = levels == null ? 1 : levels.getDouble("rate", 1);
        volume = levels == null ? 100 : levels.getDouble("volume", 100);
        muted = levels != null && levels.getBoolean("muted");
    }
    private int audioTrack = -1, subtitleTrack = -1;
    private long attachedAudioRevision;
    private final java.util.Set<Integer> attachedAudio = new java.util.HashSet<>();
    private SubtitleState subtitles;
    private long subtitleRevision;
    private final java.util.Map<Integer, String> attachedSubtitles = new java.util.HashMap<>();
    private boolean paused, closed, surfaceReady, directVideo;
    private boolean pictureReady, subtitlesReady;
    private Runnable beforeSurfaceResume;

    private void resetClock(double seconds) {
        confirmedTime = resumeTime = seconds;
        resumeRevision = 0;
        resumeDuration = 0;
        resumeEnded = false;
    }

    public void setBeforeSurfaceResume(Runnable check) {
        requireOpen();
        beforeSurfaceResume = check;
    }

    public PlaybackSurface(Context context, boolean allowSoftwareGpu) {
        super(context);
        this.allowSoftwareGpu = allowSoftwareGpu;
        android.app.ActivityManager manager = (android.app.ActivityManager)context.getSystemService(Context.ACTIVITY_SERVICE);
        android.app.ActivityManager.MemoryInfo memory = new android.app.ActivityManager.MemoryInfo();
        manager.getMemoryInfo(memory);
        shaderTier = manager.isLowRamDevice() || memory.totalMem <= 3L * 1024 * 1024 * 1024 ? "fast" : "medium";
        int mode = getResources().getConfiguration().uiMode & Configuration.UI_MODE_TYPE_MASK;
        tvOutput = mode == Configuration.UI_MODE_TYPE_TELEVISION ? new TvVideoOutputPolicy() : null;
        picture = new SurfaceView(context);
        picture.getHolder().addCallback(this);
        addView(picture, new LayoutParams(-1, -1));
        if (tvOutput != null) {
            subtitleLayer = new SurfaceView(context);
            subtitleLayer.setZOrderMediaOverlay(true);
            subtitleLayer.getHolder().setFormat(PixelFormat.TRANSLUCENT);
            subtitleLayer.getHolder().addCallback(this);
            addView(subtitleLayer, new LayoutParams(-1, -1));
        } else subtitleLayer = null;
    }

    @Override public void setVisibility(int visibility) {
        super.setVisibility(visibility);
        // SurfaceView tracks its own requested visibility. Hiding only the
        // enclosing layout can leave its Surface and paused decoder alive.
        if (picture != null) picture.setVisibility(visibility);
        if (subtitleLayer != null) subtitleLayer.setVisibility(visibility);
    }

    private static void mainThread() {
        if (Looper.myLooper() != Looper.getMainLooper()) throw new IllegalStateException("Use the Android UI thread");
    }

    private void requireOpen() {
        mainThread();
        if (closed) throw new IllegalStateException("The video surface is closed");
    }

    public void open(String path) {
        if (path == null || path.isEmpty()) throw new IllegalArgumentException("Select a media file");
        certificateAuthorities = null;
        openSource(path, new File(path).getName(), 0, false, -1, -1, 0, 0, false, "", "", "", null);
    }

    public void openNetwork(String url, String name, double position, boolean startPaused) {
        openNetwork(url, name, position, startPaused, false);
    }

    public void openNetwork(String url, String name, double position, boolean startPaused, boolean protectedContent) {
        openNetwork(url, name, position, startPaused, protectedContent, "", "");
    }

    public void openNetwork(String url, String name, double position, boolean startPaused, boolean protectedContent,
                            String referrer, String pluginId) {
        openNetwork(url, name, position, startPaused, protectedContent, referrer, pluginId, "");
    }

    public void openNetwork(String url, String name, double position, boolean startPaused, boolean protectedContent,
                            String referrer, String pluginId, String recovery) {
        openNetwork(url, name, position, startPaused, protectedContent, referrer, pluginId, recovery, -1, -1, 0, 0, null);
    }

    void openNetwork(String url, String name, double position, boolean startPaused, boolean protectedContent,
                     String referrer, String pluginId, String recovery, int audio, int subtitle, double audioMs, double subtitleMs, Bundle levels) {
        requireOpen();
        certificateAuthorities = PlaybackTrust.systemRoots(getContext());
        openSource(url, name, position, startPaused, audio, subtitle, audioMs, subtitleMs, protectedContent, referrer, pluginId, recovery, levels);
    }

    private void openSource(String path, String name, double position, boolean startPaused, int audio, int subtitle,
                            double audioMs, double subtitleMs, boolean protectedContent, String referrer, String pluginId, String recovery, Bundle levels) {
        requireOpen();
        setVisibility(VISIBLE);
        cancelOpening();
        queuedMusic = null;
        resumedMusicFrom = 0;
        if (descriptor != null || directVideo || colorCheck != null || audioTrack != -1 || subtitleTrack != -1) releasePlayer();
        clearSubtitles();
        audioTrack = audio;
        subtitleTrack = subtitle;
        audioDelayMs = audioMs;
        subtitleDelayMs = subtitleMs;
        restoreLevels(levels);
        directVideo = false;
        if (tvOutput != null) {
            tvOutput.startTitle();
            tvOutput.playbackRate(playbackRate);
        }
        document = null;
        documentError = null;
        outputNotice = null;
        attachPlayer();
        if (player != 0) {
            if (certificateAuthorities != null) setCertificateAuthorities(player, certificateAuthorities);
            loadSource(player, path, position, startPaused, audio, subtitle, 0, audioMs, subtitleMs,
                protectedContent, referrer, pluginId, recovery, playbackRate, volume, muted);
        }
        protectedSource = protectedContent;
        mediaReferrer = referrer;
        sourcePluginId = pluginId;
        localRecovery = recovery;
        source = path;
        title = name;
        resetClock(position);
        paused = startPaused;
        scheduleTvCheck();
    }

    public void setDocumentLabel(String label) {
        if (label != null && !label.isEmpty()) documentLabel = label;
    }

    /** Opens the URI granted by Android's document picker. A provider can supply a file or a pipe. */
    public void openDocument(Uri uri) {
        openDocument(uri, -1, -1);
    }

    public void openDocument(Uri uri, int audio, int subtitle) {
        openDocument(uri, audio, subtitle, 0, 0);
    }

    void openDocument(Uri uri, int audio, int subtitle, double audioMs, double subtitleMs) {
        openDocument(uri, audio, subtitle, audioMs, subtitleMs, null);
    }

    void openDocument(Uri uri, int audio, int subtitle, double audioMs, double subtitleMs, Bundle levels) {
        requireOpen();
        if (uri == null || !"content".equals(uri.getScheme())) throw new IllegalArgumentException("Select an Android document");
        setVisibility(VISIBLE);
        cancelOpening();
        releasePlayer();
        clearSubtitles();
        resumedMusicFrom = 0;
        protectedSource = false;
        mediaReferrer = "";
        sourcePluginId = "";
        localRecovery = "";
        directVideo = false;
        if (tvOutput != null) tvOutput.startTitle();
        document = uri;
        certificateAuthorities = null;
        audioTrack = audio;
        subtitleTrack = subtitle;
        audioDelayMs = audioMs;
        subtitleDelayMs = subtitleMs;
        restoreLevels(levels);
        if (tvOutput != null) tvOutput.playbackRate(playbackRate);
        title = "";
        source = null;
        documentError = null;
        outputNotice = null;
        resetClock(0);
        paused = false;
        if (surfaceReady) readDocument();
    }

    private void readDocument() {
        final Uri uri = document;
        documentError = null;
        final CancellationSignal request = new CancellationSignal();
        opening = request;
        reader.execute(() -> {
            try {
                String name = displayName(uri, request);
                ParcelFileDescriptor opened = getContext().getContentResolver().openFileDescriptor(uri, "r", request);
                if (opened == null) throw new IOException("The document provider returned no file");
                main.post(() -> {
                    if (opening != request) { closeDescriptor(opened); return; }
                    opening = null;
                    descriptor = opened;
                    title = name;
                    try {
                        attachPlayer();
                        loadSource(player, "fd://" + opened.getFd(), resumeTime, paused || resumeEnded || colorCheck != null,
                            audioTrack, subtitleTrack, 0, audioDelayMs, subtitleDelayMs, false, "", "", "", playbackRate, volume, muted);
                        scheduleTvCheck();
                    } catch (RuntimeException error) { openFailed(error); }
                });
            } catch (RuntimeException | IOException error) {
                main.post(() -> {
                    if (opening == request) { opening = null; openFailed(error); }
                });
            }
        });
    }

    private String displayName(Uri uri, CancellationSignal request) {
        try (Cursor cursor = getContext().getContentResolver().query(uri,
                new String[]{OpenableColumns.DISPLAY_NAME}, null, null, null, request)) {
            if (cursor != null && cursor.moveToFirst() && !cursor.isNull(0)) {
                String name = cursor.getString(0);
                if (!name.isEmpty()) return name;
            }
        } catch (RuntimeException error) { request.throwIfCanceled(); }
        return "";
    }

    private void cancelOpening() {
        if (opening != null) { opening.cancel(); opening = null; }
    }

    private void attachPlayer() {
        if (!surfaceReady || player != 0) return;
        SurfaceHolder output = picture.getHolder();
        player = attach(output.getSurface(), subtitleLayer == null ? null : subtitleLayer.getHolder().getSurface(), allowSoftwareGpu);
        audioRoute = new AndroidAudioRoute(getContext());
        audioRoute.apply(player);
        installMaskAssets(player, getContext().getAssets());
        if (directVideo) videoOutput(player, true);
        int width = output.getSurfaceFrame().width(), height = output.getSurfaceFrame().height();
        if (width > 0 && height > 0) resize(player, width, height);
    }

    private static void closeDescriptor(ParcelFileDescriptor file) {
        try { file.close(); } catch (IOException error) { android.util.Log.w("MMPlayback", "Closing document", error); }
    }

    private void releasePlayer() {
        cancelColorCheck();
        releaseDecoder();
    }

    private void cancelColorCheck() {
        if (colorCheck != null) {
            colorCheck.cancel();
            colorCheck = null;
            directVideo = false;
            tvOutput.restored();
        }
    }

    private void releaseDecoder() {
        main.removeCallbacks(sampleTvOutput);
        attachedAudio.clear();
        attachedAudioRevision = 0;
        attachedSubtitles.clear();
        subtitleRevision = 0;
        queuedMusic = null;
        if (audioRoute != null) { audioRoute.close(); audioRoute = null; }
        // mpv borrows this fd. Join its demuxer before the OS can reuse the number.
        if (player != 0) { release(player); player = 0; }
        if (descriptor != null) { closeDescriptor(descriptor); descriptor = null; }
    }

    public void setPaused(boolean value) {
        requireOpen();
        if (colorCheck != null) restoreGpu();
        if (player != 0) pause(player, value);
        paused = value;
        if (!paused) resumeEnded = false;
        if (tvOutput != null) tvOutput.interrupt();
        scheduleTvCheck();
    }

    public void seek(double seconds) {
        requireOpen();
        if (Double.isNaN(seconds) || Double.isInfinite(seconds) || seconds < 0) throw new IllegalArgumentException("Invalid playback position");
        if (colorCheck != null) restoreGpu();
        if (player != 0) seekTo(player, seconds);
        resumeTime = seconds;
        resumeEnded = false;
        if (tvOutput != null) tvOutput.interrupt();
    }

    public boolean seekTrack(long revision, double seconds) {
        requireOpen();
        if (Double.isNaN(seconds) || Double.isInfinite(seconds) || seconds < 0) throw new IllegalArgumentException("Invalid playback position");
        if (player == 0 || revision <= 0 || !seekOnTrack(player, revision, seconds)) return false;
        resumeTime = seconds;
        resumeEnded = false;
        // A pending PixelCopy callback is tied to the old paused frame.
        // Cancel it only after this revision has accepted the seek.
        if (colorCheck != null) restoreGpu();
        if (tvOutput != null) tvOutput.interrupt();
        return true;
    }

    static double resumePosition(long player, double fallback) {
        double time = player == 0 ? Double.NaN : position(player);
        return time >= 0 && !Double.isInfinite(time) ? time : fallback;
    }

    public double currentTime() { requireOpen(); return resumePosition(player, resumeTime); }
    public Uri currentDocument() { requireOpen(); return document; }
    public int preferredAudioTrack() { requireOpen(); return audioTrack; }
    public int preferredSubtitleTrack() { requireOpen(); return subtitleTrack; }
    double preferredAudioDelayMs() { requireOpen(); return audioDelayMs; }
    double preferredSubtitleDelayMs() { requireOpen(); return subtitleDelayMs; }
    Bundle subtitleState() { requireOpen(); return subtitles == null ? null : subtitles.save(); }

    String retainSubtitleFonts(long revision) {
        requireOpen();
        return player == 0 ? null : retainFonts(player, revision);
    }
    String subtitleSource(int id) { requireOpen(); return attachedSubtitles.get(id); }
    void restoreDocumentSubtitles(Bundle state) {
        requireOpen();
        if (document == null) throw new IllegalStateException("Select a document");
        subtitles = SubtitleState.from(state);
        subtitleRevision = 0;
    }

    private void clearSubtitles() {
        subtitles = null;
        subtitleRevision = 0;
        attachedSubtitles.clear();
        fitPicture();
    }

    private void syncSubtitles(long revision) {
        subtitles = SubtitleState.read(player, revision);
        subtitleRevision = revision;
        subtitleTrack = attachedSubtitles.containsKey(subtitles.primary) ? 0 : subtitles.primary;
        subtitleDelayMs = subtitles.primaryDelay;
        fitPicture();
    }

    // MediaCodec owns the direct video surface. Keep its aspect ratio and
    // leave the independent translucent subtitle surface at full resolution.
    private void fitPicture() {
        if (subtitleLayer == null) return;
        float scale = directVideo && subtitles != null && subtitles.bar() ? 0.75f : 1f;
        picture.setPivotX(picture.getWidth() * 0.5f);
        picture.setPivotY(0);
        picture.setScaleX(scale);
        picture.setScaleY(scale);
    }

    @Override protected void onLayout(boolean changed, int left, int top, int right, int bottom) {
        super.onLayout(changed, left, top, right, bottom);
        fitPicture();
    }

    private void setDirectVideoOutput(boolean direct) {
        if (directVideo == direct) return;
        if (player != 0) videoOutput(player, direct);
        directVideo = direct;
        fitPicture();
    }

    /** A manual selection stays active for this title, including across seeks and surface recreation. */
    public void setVideoOutputMode(String mode) {
        requireOpen();
        if (tvOutput == null || title == null) throw new IllegalStateException("Select a television video");
        TvVideoOutputPolicy.Mode selected = TvVideoOutputPolicy.Mode.parse(mode);
        if (tvOutput.preference() == selected) return;
        if (colorCheck != null) restoreGpu();
        boolean direct = selected == TvVideoOutputPolicy.Mode.DIRECT;
        boolean reopen = false;
        if (directVideo != direct && player != 0) {
            try { reopen = new JSONObject(info(player)).optBoolean("seekable"); }
            catch (JSONException error) { throw new IllegalStateException(error); }
        }
        if (reopen) {
            // MediaCodec and EGL must relinquish the native window before the other output acquires it.
            resumeTime = resumePosition(player, resumeTime);
            reopenOnOutput(direct);
        } else { setDirectVideoOutput(direct); }
        tvOutput.setPreference(selected);
        if (selected == TvVideoOutputPolicy.Mode.AUTO && outputNotice != null) tvOutput.restored();
        scheduleTvCheck();
    }

    private void scheduleTvCheck() {
        if (tvOutput == null) return;
        main.removeCallbacks(sampleTvOutput);
        if (player != 0 && colorCheck == null && !paused && !resumeEnded && documentError == null && !tvOutput.finished() && (!directVideo || tvOutput.automaticDirect()))
            main.postDelayed(sampleTvOutput, 1000);
    }

    private void checkTvOutput() {
        if (player == 0) return;
        double time = resumePosition(player, resumeTime);
        resumeTime = time;
        try {
            JSONObject state = new JSONObject(info(player));
            Display display = picture.getDisplay();
            TvVideoOutputPolicy.Change change = tvOutput.observe(SystemClock.elapsedRealtime(), time,
                state.optLong("dropped", -1), state.optString("output"), state.optString("hardwareDecoder"),
                state.optBoolean("seekable"), state.optDouble("sourceFps"), display == null ? 0 : display.getRefreshRate(),
                state.optDouble("videoPts"));
            if (change == TvVideoOutputPolicy.Change.DIRECT) {
                android.util.Log.i("MMPlayback", "GPU dropped frames in two consecutive windows: " + state);
                String transfer = state.optString("transfer");
                if (hasDolbyVision(state)) {
                    outputNotice = "dolby-mapping";
                    tvOutput.restored();
                } else if (!protectedSource && Build.VERSION.SDK_INT >= 24 && !"pq".equals(transfer) && !"hlg".equals(transfer))
                    compareTvOutputs();
                else if (supportsDirectTransfer(display, transfer))
                    reopenOnOutput(true);
                else {
                    outputNotice = "tone-mapping";
                    tvOutput.restored();
                }
            } else if (change == TvVideoOutputPolicy.Change.RESTORE_GPU) {
                failedDirect();
            }
        } catch (RuntimeException | JSONException error) {
            if (tvOutput.automaticDirect()) failedDirect();
            else documentError = error.toString();
        }
        scheduleTvCheck();
    }

    private static boolean supportsDirectTransfer(Display display, String transfer) {
        if (!"pq".equals(transfer) && !"hlg".equals(transfer)) return true;
        if (Build.VERSION.SDK_INT < 24 || display == null) return false;
        Display.HdrCapabilities capabilities = display.getHdrCapabilities();
        if (capabilities == null) return false;
        boolean hdr10 = false, hlg = false;
        for (int type : capabilities.getSupportedHdrTypes()) {
            hdr10 |= type == Display.HdrCapabilities.HDR_TYPE_HDR10;
            hlg |= type == Display.HdrCapabilities.HDR_TYPE_HLG;
        }
        return TvVideoOutputPolicy.supportsTransfer(transfer, hdr10, hlg);
    }

    private void compareTvOutputs() {
        pause(player, true);
        // Keep the frame already presented by the running GPU decoder as the color reference.
        // Seeking here would flush it and compare two decoder startup frames.
        double anchor = resumePosition(player, resumeTime);
        colorCheck = new TvSurfaceColorCheck(main, new TvSurfaceColorCheck.Player() {
            @Override public SurfaceView picture() { return picture; }

            @Override public boolean ready(boolean direct) {
                if (player == 0) return false;
                try {
                    JSONObject stats = new JSONObject(info(player));
                    double time = position(player);
                    return Math.abs(time - anchor) < 0.12 && (direct
                        ? "mediacodec_embed".equals(stats.optString("output")) && "mediacodec".equals(stats.optString("hardwareDecoder"))
                        : "gpu-next".equals(stats.optString("output")));
                } catch (JSONException error) { throw new IllegalStateException(error); }
            }
            @Override public void switchToDirect() {
                resumeTime = anchor;
                reopenOnOutput(true);
            }
            @Override public void finish(boolean accepted, String reason) {
                colorCheck = null;
                android.util.Log.i("MMPlayback", "Automatic surface comparison: " + reason);
                resumeTime = anchor;
                outputNotice = accepted ? null : reason;
                if (!accepted) {
                    restoreGpu();
                    return;
                }
                tvOutput.interrupt();
                try {
                    pause(player, paused);
                    scheduleTvCheck();
                } catch (RuntimeException error) { failedDirect(); }
            }
        });
        colorCheck.start();
    }

    private void failedDirect() {
        outputNotice = "direct-failed";
        restoreGpu();
    }

    private void restoreGpu() {
        boolean reopen = directVideo || player == 0;
        cancelColorCheck();
        tvOutput.restored();
        if (reopen) reopenOnOutput(false);
        else {
            pause(player, paused);
            scheduleTvCheck();
        }
    }

    private void reopenOnOutput(boolean direct) {
        cancelOpening();
        releaseDecoder();
        directVideo = direct;
        if (!surfaceReady) return;
        // A producer can disconnect while its last image remains queued on the Surface.
        // Give the new decoder an empty queue so PixelCopy can only read its own output.
        int left = picture.getLeft(), top = picture.getTop(), width = picture.getWidth(), height = picture.getHeight();
        pictureReady = surfaceReady = false;
        picture.getHolder().removeCallback(this);
        removeView(picture);
        picture = new SurfaceView(getContext());
        picture.setVisibility(getVisibility());
        picture.getHolder().addCallback(this);
        addView(picture, 0, new LayoutParams(-1, -1));
        // A React Native host can retain its current layout when only this native child changes.
        if (width > 0 && height > 0) {
            picture.measure(MeasureSpec.makeMeasureSpec(width, MeasureSpec.EXACTLY), MeasureSpec.makeMeasureSpec(height, MeasureSpec.EXACTLY));
            picture.layout(left, top, left + width, top + height);
            fitPicture();
        }
    }

    private void openFailed(Exception error) {
        if (directVideo && tvOutput != null && tvOutput.automaticDirect()) {
            failedDirect();
        } else {
            documentError = error.toString();
            releasePlayer();
        }
    }
    private void restoreDocumentTracks(long revision) throws JSONException {
        if (revision > 0 && revision != subtitleRevision && subtitles != null && document != null) {
            // Network sources renew their grants in the library controller.
            // Only a reopened local document can reuse the same decoder ids.
            chooseTrack(player, revision, true, subtitles.primary);
            SubtitleState.command(player, revision, "select", "id", subtitles.secondary);
            subtitles.restoreSettings(player, revision);
            syncSubtitles(revision);
        }
    }

    private void rememberClock(JSONObject state) throws JSONException {
        long revision = state.optLong("trackRevision");
        boolean available = revision > 0 && !state.optBoolean("buffering") && !state.isNull("time");
        state.put("timeAvailable", available);
        // Prefetch does not switch the current item. Only mpv's entry identity
        // confirms a gapless handover, including two occurrences of one URL.
        if (revision > 0 && queuedMusic != null && state.optLong("musicFrom") == queuedMusic.from) {
            source = queuedMusic.url;
            sourcePluginId = queuedMusic.pluginId;
            resumedMusicFrom = queuedMusic.from;
            queuedMusic = null;
            mediaReferrer = localRecovery = "";
            audioTrack = subtitleTrack = -1;
            clearSubtitles();
            audioDelayMs = subtitleDelayMs = 0;
            resetClock(0);
        }
        // A surface can disappear between the native transition and the
        // first poll by the queue owner. Preserve the predecessor on reopen.
        if (revision > 0 && resumedMusicFrom != 0 && state.isNull("musicFrom"))
            state.put("musicFrom", resumedMusicFrom);
        if (revision > 0) {
            resumeRevision = revision;
            double duration = state.optDouble("duration");
            if (Double.isFinite(duration) && duration > 0) resumeDuration = duration;
            // Reopening the last paused frame on a replacement Surface does
            // not mean the user replayed the title. Only a seek or play (or
            // the next playlist entry) clears a confirmed end.
            if (resumeEnded) {
                state.put("time", confirmedTime).put("duration", resumeDuration).put("paused", paused).put("ended", true);
                return;
            }
            if (state.optBoolean("ended") && !state.optBoolean("buffering")) {
                resumeEnded = true;
                paused = state.optBoolean("paused", paused);
            }
        }
        if (available) confirmedTime = resumeTime = state.getDouble("time");
        else {
            if (resumeEnded && document != null && resumeDuration > 0) confirmedTime = resumeTime = resumeDuration;
            state.put("time", confirmedTime);
        }
    }

    public JSONObject status() throws JSONException {
        requireOpen();
        if (documentError != null) throw new IllegalStateException(documentError);
        JSONObject state = null;
        if (player != 0) {
            try {
                audioRoute.apply(player);
                state = new JSONObject(snapshot(player));
                restoreDocumentTracks(state.optLong("trackRevision"));
                rememberClock(state);
            }
            catch (IllegalStateException error) {
                // Changing the video surface cannot resolve a refused HTTP request.
                if (error.getMessage() != null && error.getMessage().startsWith("media-http-")) throw error;
                if (tvOutput == null || !tvOutput.automaticDirect()) throw error;
                failedDirect();
            }
        }
        if (state == null) state = new JSONObject()
            .put("subtitleRows", 0)
            .put("time", confirmedTime).put("timeAvailable", false).put("duration", 0).put("paused", paused || title == null).put("ended", false);
        if (tvOutput != null) state.put("outputMode", tvOutput.preference().key);
        if (protectedSource || directVideo) {
            state.put("videoShaderAvailable", false);
            state.put("videoMaskProviders", new org.json.JSONArray());
        }
        if (protectedSource) state.put("playbackFilters", new org.json.JSONArray());
        state.put("videoShaderTier", shaderTier);
        if (outputNotice != null && tvOutput.preference() == TvVideoOutputPolicy.Mode.AUTO) state.put("outputNotice", outputNotice);
        if (colorCheck != null) state.put("paused", paused);
        String display = document != null && "".equals(title) ? documentLabel : title;
        return state.put("title", display == null ? JSONObject.NULL : display);
    }

    // SurfaceView can destroy its decoder before the owner processes Stop or
    // a grant deadline. Keep the revision out of status() while no decoder is
    // present, but pair the saved position with its original revision here.
    public JSONObject finalClock() throws JSONException {
        requireOpen();
        if (title == null) return null;
        boolean stoppedPaused = paused;
        if (player != 0) {
            try { stoppedPaused = status().optBoolean("paused", paused); }
            catch (IllegalStateException unavailable) { /* Use the last confirmed sample. */ }
        }
        if (resumeRevision == 0) return null;
        return new JSONObject().put("trackRevision", resumeRevision).put("time", confirmedTime)
            .put("duration", resumeDuration).put("paused", stoppedPaused).put("ended", resumeEnded);
    }

    public String statistics() {
        requireOpen();
        if (documentError != null) throw new IllegalStateException(documentError);
        return player == 0 ? "{}" : info(player);
    }

    public String tracks() {
        requireOpen();
        return player == 0 ? "{\"revision\":0,\"tracks\":[]}" : trackList(player);
    }

    public void selectRendition(long revision, int id) {
        requireOpen();
        chooseRendition(player, revision, id);
    }

    public void selectTrack(long revision, boolean subtitle, int id) {
        requireOpen();
        chooseTrack(player, revision, subtitle, id);
        if (subtitle) syncSubtitles(revision);
        // A companion file gets fresh mpv ids on every open. Only embedded
        // ids can be passed to loadfile before the owner reattaches sidecars.
        else audioTrack = revision == attachedAudioRevision && attachedAudio.contains(id) ? -1 : id;
    }

    public int subtitleControl(long revision, String request) {
        requireOpen();
        int id = controlSubtitlesIn(player, revision, request, getContext().getCacheDir().getAbsolutePath());
        if (id > 0) {
            try { attachedSubtitles.put(id, new JSONObject(request).getString("source")); }
            catch (JSONException error) { throw new IllegalArgumentException(error); }
        }
        syncSubtitles(revision);
        return id;
    }

    public void updateForegroundMask(long revision, String update) {
        requireOpen();
        if (protectedSource || directVideo) throw new IllegalStateException("Foreground mask surface unavailable");
        updateMask(player, revision, update);
    }

    public String playbackFilter(long revision, String request) {
        requireOpen();
        if (protectedSource) throw new IllegalStateException("Protected media");
        return filterRequest(player, revision, request);
    }

    private static native String filterRequest(long player, long revision, String request);

    public String timelinePreview(long revision, String request) {
        requireOpen();
        if (protectedSource) return "empty";
        return previewRequest(player, revision, request);
    }

    private static native String previewRequest(long player, long revision, String request);

    public void setVideoShaders(long revision, String selection) {
        requireOpen();
        if (protectedSource || directVideo) throw new IllegalStateException("Video shader surface unavailable");
        applyShaders(player, revision, selection, getContext().getCacheDir().getAbsolutePath());
    }

    public void setPlaybackLevel(long revision, String key, double value) {
        requireOpen();
        adjustLevel(player, revision, key, value);
        switch (key) {
            case "rate":
                playbackRate = value;
                if (tvOutput != null) tvOutput.playbackRate(value);
                break;
            case "volume": volume = value; break;
            case "muted": muted = value == 1; break;
        }
    }

    public void setTrackDelay(long revision, boolean subtitle, double milliseconds) {
        requireOpen();
        delayTrack(player, revision, subtitle, milliseconds);
        if (subtitle) syncSubtitles(revision);
        else audioDelayMs = milliseconds;
    }

    private static native void libraryVideo(long player, long revision, String url);

    public void selectLibraryVideo(long revision, String url) {
        requireOpen();
        if (protectedSource) throw new IllegalStateException("Protected media");
        libraryVideo(player, revision, url);
    }

    private static native void musicQueue(long player, long revision, String url, double gainDb, String pluginId);

    public void queueMusic(long revision, String url, double gainDb, String pluginId) {
        requireOpen();
        if (protectedSource) throw new IllegalStateException("Protected media");
        musicQueue(player, revision, url, gainDb, pluginId);
        queuedMusic = url.isEmpty() ? null : new QueuedMusic(revision, url, pluginId);
    }

    private static native String libraryAudio(long player, long revision, String url);

    public String loadLibraryAudio(long revision, String url) {
        requireOpen();
        if (protectedSource) throw new IllegalStateException("Protected media");
        String result = libraryAudio(player, revision, url);
        if (revision != attachedAudioRevision) {
            attachedAudio.clear();
            attachedAudioRevision = revision;
        }
        try {
            org.json.JSONArray tracks = new org.json.JSONArray(result);
            for (int i = 0; i < tracks.length(); i++) attachedAudio.add(tracks.getInt(i));
        } catch (JSONException error) {
            throw new IllegalStateException("Invalid audio attachment", error);
        }
        return result;
    }

    public int loadRemoteSubtitle(long revision, String source, String name, String language) {
        requireOpen();
        int id = addRemoteSubtitle(player, revision, source, name, language);
        attachedSubtitles.put(id, source);
        syncSubtitles(revision);
        return id;
    }

    @Override public void surfaceCreated(SurfaceHolder holder) {
        if (holder == picture.getHolder()) pictureReady = true;
        else if (subtitleLayer != null && holder == subtitleLayer.getHolder()) subtitlesReady = true;
        else return;
        if (closed || surfaceReady || !pictureReady || (subtitleLayer != null && !subtitlesReady)) return;
        surfaceReady = true;
        try {
            if (document != null) readDocument();
            else if (source != null) {
                // A new Surface can precede Activity.onResume after sleep.
                // Give the owner a chance to revoke the saved URL first.
                if (beforeSurfaceResume != null) beforeSurfaceResume.run();
                if (closed || !surfaceReady || source == null) return;
                attachPlayer();
                if (certificateAuthorities != null) setCertificateAuthorities(player, certificateAuthorities);
                loadSource(player, source, resumeTime, paused || resumeEnded || colorCheck != null,
                    audioTrack, subtitleTrack, 0, audioDelayMs, subtitleDelayMs, protectedSource, mediaReferrer, sourcePluginId, localRecovery, playbackRate, volume, muted);
                scheduleTvCheck();
            }
        } catch (RuntimeException error) { openFailed(error); }
    }

    @Override public void surfaceChanged(SurfaceHolder holder, int format, int width, int height) {
        if (holder == picture.getHolder() && player != 0 && width > 0 && height > 0) resize(player, width, height);
    }

    @Override public void surfaceDestroyed(SurfaceHolder holder) {
        if (holder == picture.getHolder()) pictureReady = false;
        else if (subtitleLayer != null && holder == subtitleLayer.getHolder()) subtitlesReady = false;
        else return;
        if (!surfaceReady) return;
        surfaceReady = false;
        if (tvOutput != null) tvOutput.interrupt();
        cancelOpening();
        try {
            if (player != 0) {
                // EOF or a gapless handover may arrive between the last UI
                // poll and Surface destruction. Save a single decoder sample
                // without reattaching subtitles to a dying output.
                try { rememberClock(new JSONObject(snapshot(player))); }
                catch (JSONException | IllegalStateException unavailable) { }
            }
        }
        finally { releasePlayer(); }
    }

    public void stop() {
        requireOpen();
        cancelOpening();
        releasePlayer();
        title = null;
        clearSubtitles();
        documentError = null;
        document = null;
        outputNotice = null;
        source = null;
        resumedMusicFrom = 0;
        certificateAuthorities = null;
        directVideo = false;
        audioTrack = subtitleTrack = -1;
        audioDelayMs = subtitleDelayMs = 0;
        restoreLevels(null);
        resetClock(0);
        paused = true;
        setVisibility(INVISIBLE);
    }

    @Override public void close() {
        mainThread();
        if (closed) return;
        stop();
        beforeSurfaceResume = null;
        closed = true;
        picture.getHolder().removeCallback(this);
        if (subtitleLayer != null) subtitleLayer.getHolder().removeCallback(this);
        reader.shutdown();
    }

    private static native void installMaskAssets(long player, android.content.res.AssetManager assets);
    static native long attach(Surface surface, Surface subtitles, boolean software);
    static native void spatialSubtitles(long player, int track, int width, int height);
    static void load(long player, String source, double position, boolean paused) {
        loadTracks(player, source, position, paused, -1, -1);
    }
    static void loadTracks(long player, String source, double position, boolean paused, int audio, int subtitle) {
        loadTracksAtDelay(player, source, position, paused, audio, subtitle, 0);
    }
    static void loadTracksAtDelay(long player, String source, double position, boolean paused, int audio, int subtitle, int delayUs) {
        loadSource(player, source, position, paused, audio, subtitle, delayUs, 0, 0, false, "", "", "", 1, 100, false);
    }
    static native void loadSource(long player, String source, double position, boolean paused, int audio, int subtitle,
                                  int delayUs, double audioDelayMs, double subtitleDelayMs, boolean protectedContent, String referrer, String pluginId,
                                  String recovery, double rate, double volume, boolean muted);
    static native void pause(long player, boolean paused);
    static native void seekTo(long player, double seconds);
    private static native boolean seekOnTrack(long player, long revision, double seconds);
    static native double position(long player);
    static native double audioPts(long player);
    static native String snapshot(long player);
    static native void adjustLevel(long player, long revision, String key, double value);
    static native void delayTrack(long player, long revision, boolean subtitle, double milliseconds);
    static native void setCertificateAuthorities(long player, String path);
    static native int addRemoteSubtitle(long player, long revision, String source, String title, String language);
    static int controlSubtitles(long player, long revision, String request) {
        return controlSubtitlesIn(player, revision, request, "");
    }
    static native int controlSubtitlesIn(long player, long revision, String request, String cache);
    private static native String retainFonts(long player, long revision);
    static native void releaseFonts(String key);
    static native void useFonts(long player, long revision, String cache, String key);
    static native void resize(long player, int width, int height);
    static native void headsetSurface(long player, int width, int height);
    static native void videoOutput(long player, boolean direct);
    static native void audioOutput(long player, boolean useAAudio, String codecs);
    static native void hevcStereo(long player);
    static native void mvcStereo(long player);
    public static boolean hasDolbyVision(JSONObject info) {
        return info.optInt("dolbyVisionProfile", 0) > 0 || "dolbyvision".equals(info.optString("colorMatrix"));
    }
    static native void headsetToneMap(long player, boolean dolbyVision);
    static native String info(long player);
    static native String trackList(long player);
    static native void chooseRendition(long player, long revision, int id);
    static native void chooseTrack(long player, long revision, boolean subtitle, int id);
    private static native void updateMask(long player, long revision, String update);
    private static native void applyShaders(long player, long revision, String selection, String cache);
    static native void release(long player);
}
