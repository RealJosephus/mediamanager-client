package dev.mediamanager.playback;

/** Counts dropped pictures only across uninterrupted, advancing GPU playback. */
final class TvVideoOutputPolicy {
    enum Change { NONE, DIRECT, RESTORE_GPU }
    private enum Phase { GPU, CHECKING, DIRECT, RESTORED }
    private Phase phase = Phase.GPU;
    private long lastTime, lastDrops, unconfirmedSince;
    private double lastPosition, switchPosition;
    private int slowWindows;

    void startTitle() {
        phase = Phase.GPU;
        interrupt();
    }

    void interrupt() {
        lastTime = -1;
        slowWindows = 0;
        unconfirmedSince = -1;
        switchPosition = Double.NaN;
    }

    boolean automaticDirect() { return phase == Phase.CHECKING || phase == Phase.DIRECT; }
    boolean finished() { return phase == Phase.RESTORED; }
    void restored() { phase = Phase.RESTORED; }

    Change observe(long now, double position, long dropped, String output, String decoder, boolean seekable) {
        if (automaticDirect()) {
            if (Double.isNaN(switchPosition)) switchPosition = position;
            boolean advancing = phase == Phase.DIRECT || position > switchPosition + 0.08;
            if ("mediacodec_embed".equals(output) && "mediacodec".equals(decoder) && advancing) {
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
        long elapsed = now - lastTime;
        double advance = position - lastPosition;
        boolean playing = lastTime >= 0 && elapsed >= 700 && elapsed <= 1600
                && advance >= elapsed * 0.00045 && advance <= elapsed * 0.00155;
        slowWindows = playing && dropped - lastDrops >= 4 ? slowWindows + 1 : 0;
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
