package dev.mediamanager.playback;

import static dev.mediamanager.playback.TvVideoOutputPolicy.Change.*;

public final class TvVideoOutputPolicyTest {
    private static void expect(TvVideoOutputPolicy.Change expected, TvVideoOutputPolicy.Change actual) {
        if (expected != actual) throw new AssertionError("Expected " + expected + ", got " + actual);
    }

    private static TvVideoOutputPolicy.Change gpu(TvVideoOutputPolicy policy, long second, double position, long drops) {
        return policy.observe(second * 1000, position, drops, "gpu-next", "mediacodec-copy", true, 30, 60, position);
    }

    private static TvVideoOutputPolicy.Change direct(TvVideoOutputPolicy policy, long second, double position, double picture) {
        return policy.observe(second * 1000, position, 0, "mediacodec_embed", "mediacodec", true, 30, 60, picture);
    }

    public static void main(String[] args) {
        int[] gpu = {0xffff0000, 0xff1f409f, 0xff00ff01, 0xff808080, 0xff0100ff};
        int[] direct = {0xffec0009, 0xff344ca6, 0xff25ff17, 0xff8d8c8d, 0xff0b00f7};
        int[] encoded = {0xfffe0000, 0xff1f3f9f, 0xff00fe00, 0xff808080, 0xff0000fe};
        if (TvVideoOutputPolicy.matchColors(gpu, direct) || !TvVideoOutputPolicy.matchColors(gpu, encoded)
                || TvVideoOutputPolicy.matchColors(new int[8], new int[8]))
            throw new AssertionError("TV color comparison accepted a changed color or an empty black frame");
        int[] letterboxed = new int[100], sampled = new int[100];
        java.util.Arrays.fill(letterboxed, 40, 60, 0xff808080);
        java.util.Arrays.fill(sampled, 40, 60, 0xff8d8c8d);
        if (TvVideoOutputPolicy.matchColors(letterboxed, sampled))
            throw new AssertionError("Black bars hid a systematic midtone shift below the single-pixel threshold");
        java.util.Arrays.fill(sampled, 40, 60, 0xff82807f);
        sampled[40] = 0xffeeeeee;
        if (!TvVideoOutputPolicy.matchColors(letterboxed, sampled))
            throw new AssertionError("Normal quantization and an isolated resampling edge should match");
        if (TvVideoOutputPolicy.supportsTransfer("pq", false, true)
                || TvVideoOutputPolicy.supportsTransfer("hlg", true, false)
                || !TvVideoOutputPolicy.supportsTransfer("pq", true, false)
                || !TvVideoOutputPolicy.supportsTransfer("hlg", false, true)
                || !TvVideoOutputPolicy.supportsTransfer("bt.1886", false, false))
            throw new AssertionError("TV direct output must support the source transfer");
        TvVideoOutputPolicy policy = new TvVideoOutputPolicy();
        policy.startTitle();
        expect(NONE, gpu(policy, 1, 1, 100));
        expect(NONE, gpu(policy, 2, 2, 104));
        expect(NONE, gpu(policy, 3, 3, 104));
        expect(NONE, gpu(policy, 4, 4, 108));
        expect(NONE, gpu(policy, 5, 40, 130));
        expect(NONE, gpu(policy, 6, 40, 140));
        policy.interrupt();
        expect(NONE, gpu(policy, 8, 41, 145));
        expect(NONE, gpu(policy, 9, 42, 149));
        expect(DIRECT, gpu(policy, 10, 43, 153));
        expect(NONE, direct(policy, 11, 44, 44));
        expect(NONE, direct(policy, 18, 51, 51));
        expect(NONE, policy.observe(19000, 51, -1, "", "", true, 30, 60, Double.NaN));
        expect(RESTORE_GPU, policy.observe(24000, 51, -1, "", "", true, 30, 60, Double.NaN));
        for (int i = 25; i < 32; i++) expect(NONE, gpu(policy, i, i, i * 10));

        policy.startTitle();
        for (int i = 1; i < 5; i++) {
            expect(NONE, policy.observe(i * 1000, i, i * 10, "gpu-next", "no", true, 30, 60, i));
            expect(NONE, policy.observe(i * 1000, i, i * 10, "gpu-next", "mediacodec", false, 30, 60, i));
        }
        expect(NONE, gpu(policy, 6, 6, 0));
        expect(NONE, gpu(policy, 7, 7, 6));
        expect(DIRECT, gpu(policy, 8, 8, 13));
        expect(NONE, direct(policy, 9, 8, 8));
        expect(RESTORE_GPU, direct(policy, 13, 8, 8));
        for (String value : new String[]{"gpu", "direct"}) {
            policy.setPreference(TvVideoOutputPolicy.Mode.parse(value));
            if (!value.equals(policy.preference().key)) throw new AssertionError("Lost manual selection");
            for (int i = 1; i < 7; i++) expect(NONE, gpu(policy, i, i, i * 10));
        }
        try {
            TvVideoOutputPolicy.Mode.parse("unknown");
            throw new AssertionError("Accepted unknown output");
        } catch (IllegalArgumentException expected) { }
        if (!"direct".equals(policy.preference().key)) throw new AssertionError("Invalid selection changed output");
        policy.startTitle();
        if (!"auto".equals(policy.preference().key)) throw new AssertionError("A new title must start in automatic mode");
        expect(NONE, gpu(policy, 1, 1, 0));
        expect(NONE, gpu(policy, 2, 2, 8));
        expect(DIRECT, gpu(policy, 3, 3, 16));
        policy.startTitle();
        for (int i = 1; i <= 8; i++) {
            long now = i * 1100L;
            expect(NONE, policy.observe(now, now / 1000.0, i * 67, "gpu-next", "mediacodec-copy", true, 120, 59.94, now / 1000.0));
        }
        expect(NONE, policy.observe(9800, 9.8, 8 * 67 + 70, "gpu-next", "mediacodec-copy", true, 120, 59.94, 9.8));
        expect(DIRECT, policy.observe(10800, 10.8, 8 * 67 + 140, "gpu-next", "mediacodec-copy", true, 120, 59.94, 10.8));

        policy.startTitle();
        expect(NONE, gpu(policy, 1, 1, 0));
        expect(NONE, gpu(policy, 2, 2, 9));
        policy.playbackRate(2);
        expect(NONE, gpu(policy, 3, 4, 18));
        expect(NONE, gpu(policy, 4, 6, 27));
        expect(DIRECT, gpu(policy, 5, 8, 36));
        expect(NONE, direct(policy, 6, 10, 10));
        for (int i = 7; i <= 13; i++) expect(NONE, direct(policy, i, 10, 10)); // Buffering
        for (int i = 14; i <= 17; i++) expect(NONE, direct(policy, i, 10 + (i - 13) * 2, 10));
        expect(NONE, direct(policy, 18, 20, 20));
        expect(NONE, direct(policy, 19, 22, 20));
        policy.interrupt();
        for (int i = 20; i < 26; i++) expect(NONE, direct(policy, i, i * 2, 40));
        expect(RESTORE_GPU, direct(policy, 26, 52, 40));

        policy.startTitle();
        policy.playbackRate(3);
        // Ninety source frames per second on a 60 Hz panel at 3x speed.
        for (int i = 1; i <= 6; i++) expect(NONE, gpu(policy, i, i * 3, i * 30));
        expect(NONE, gpu(policy, 7, 21, 214));
        expect(DIRECT, gpu(policy, 8, 24, 248));
        expect(NONE, direct(policy, 9, 27, 27));
        for (int i = 10; i <= 20; i++) expect(NONE, direct(policy, i, i * 3, Double.NaN));
        System.out.println("TV output verified for cadence, speed changes, frozen pictures, buffering, seeks, pause and recovery");
    }
}
