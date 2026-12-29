package dev.mediamanager.playback;

/** Counts dropped pictures only across uninterrupted, advancing GPU playback. */
final class TvVideoOutputPolicy {
    enum Change { NONE, DIRECT, RESTORE_GPU }
    enum Mode {
        AUTO("auto"), GPU("gpu"), DIRECT("direct");
        final String key;
        Mode(String key) { this.key = key; }
        static Mode parse(String value) {
            for (Mode mode : values()) if (mode.key.equals(value)) return mode;
            throw new IllegalArgumentException("Invalid television video output");
        }
    }
    private enum Phase { GPU, CHECKING, DIRECT, RESTORED }
    private Phase phase = Phase.GPU;
    private Mode preference = Mode.AUTO;
    private long lastTime, lastDrops, unconfirmedSince;
    private double lastPosition, switchPosition, lastPicture;
    private double speed = 1;
    private int slowWindows;

    void startTitle() {
        speed = 1;
        setPreference(Mode.AUTO);
    }

    void playbackRate(double value) {
        if (value == speed) return;
        speed = value;
        interrupt();
    }

    void setPreference(Mode value) {
        preference = value;
        phase = Phase.GPU;
        interrupt();
    }

    Mode preference() { return preference; }
    void interrupt() {
        lastTime = -1;
        slowWindows = 0;
        unconfirmedSince = -1;
        switchPosition = Double.NaN;
        lastPicture = Double.NaN;
    }

    boolean automaticDirect() { return phase == Phase.CHECKING || phase == Phase.DIRECT; }
    boolean finished() { return phase == Phase.RESTORED || preference != Mode.AUTO; }
    void restored() { phase = Phase.RESTORED; }

    static boolean supportsTransfer(String transfer, boolean hdr10, boolean hlg) {
        return "pq".equals(transfer) ? hdr10 : !"hlg".equals(transfer) || hlg;
    }

    static boolean matchColors(int[] gpu, int[] direct) {
        if (gpu.length == 0 || gpu.length != direct.length) return false;
        int visible = 0, changed = 0, visibleError = 0;
        for (int i = 0; i < gpu.length; i++) {
            int r = (gpu[i] >> 16) & 255, g = (gpu[i] >> 8) & 255, b = gpu[i] & 255;
            int redError = Math.abs(r - ((direct[i] >> 16) & 255));
            int greenError = Math.abs(g - ((direct[i] >> 8) & 255));
            int blueError = Math.abs(b - (direct[i] & 255));
            int error = Math.max(redError, Math.max(greenError, blueError));
            if (error >= 30) changed++;
            if (Math.max(r, Math.max(g, b)) >= 40) {
                visible++;
                // Limit the influence of isolated edges but count a cast across the entire picture.
                visibleError += Math.min(error, 30);
            }
        }
        return visible * 10 >= gpu.length && changed * 50 <= gpu.length && visibleError <= 8 * visible;
    }

    Change observe(long now, double position, long dropped, String output, String decoder, boolean seekable,
                   double sourceFps, double displayHz, double picture) {
        long elapsed = now - lastTime;
        double advance = position - lastPosition;
        boolean playing = lastTime >= 0 && elapsed >= 700 && elapsed <= 1600
                && advance >= speed * elapsed * 0.00045 && advance <= speed * elapsed * 0.00155;
        if (automaticDirect()) {
            if (Double.isNaN(switchPosition)) switchPosition = position;
            boolean advancing = phase == Phase.DIRECT || position > switchPosition + 0.08;
            // A MediaCodec surface can stop presenting while the audio clock
            // and output names still look healthy. Only count continuous movie
            // time, and only when there should be at least one frame per poll.
            boolean frozen = phase == Phase.DIRECT && playing && sourceFps * advance >= 1
                    && Double.isFinite(picture) && picture == lastPicture;
            lastPosition = position;
            lastTime = now;
            lastPicture = picture;
            if ("mediacodec_embed".equals(output) && "mediacodec".equals(decoder) && advancing && !frozen) {
                phase = Phase.DIRECT;
                unconfirmedSince = -1;
            } else if (unconfirmedSince < 0) {
                unconfirmedSince = now;
            } else if (now - unconfirmedSince >= 4500) {
                restored();
                return Change.RESTORE_GPU;
            }
            return Change.NONE;
        }
        if (finished() || !seekable || !"gpu-next".equals(output)
                || !("mediacodec".equals(decoder) || "mediacodec-copy".equals(decoder)) || dropped < 0) {
            interrupt();
            return Change.NONE;
        }
        // A 60 Hz screen can only present half the pictures of a 120 fps movie even on an idle GPU.
        double unavoidable = playing && sourceFps > 0 && sourceFps < Double.POSITIVE_INFINITY && displayHz > 0
                ? Math.ceil(Math.max(0, sourceFps * advance - displayHz * elapsed / 1000.0)) : 0;
        slowWindows = playing && dropped - lastDrops - unavoidable >= 4 ? slowWindows + 1 : 0;
        lastTime = now;
        lastDrops = dropped;
        lastPosition = position;
        if (slowWindows < 2) return Change.NONE;
        phase = Phase.CHECKING;
        unconfirmedSince = now;
        switchPosition = position;
        return Change.DIRECT;
    }
}
