package dev.mediamanager.playback;

import static dev.mediamanager.playback.TvVideoOutputPolicy.Change.*;

public final class TvVideoOutputPolicyTest {
    private static void expect(TvVideoOutputPolicy.Change expected, TvVideoOutputPolicy.Change actual) {
        if (expected != actual) throw new AssertionError("Expected " + expected + ", got " + actual);
    }

    private static TvVideoOutputPolicy.Change gpu(TvVideoOutputPolicy policy, long second, double position, long drops) {
        return policy.observe(second * 1000, position, drops, "gpu-next", "mediacodec-copy", true);
    }

    public static void main(String[] args) {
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
        expect(NONE, policy.observe(11000, 44, 0, "mediacodec_embed", "mediacodec", true));
        expect(NONE, policy.observe(18000, 51, 0, "mediacodec_embed", "mediacodec", true));
        expect(NONE, policy.observe(19000, 51, -1, "", "", true));
        expect(RESTORE_GPU, policy.observe(24000, 51, -1, "", "", true));
        for (int i = 25; i < 32; i++) expect(NONE, gpu(policy, i, i, i * 10));

        policy.startTitle();
        for (int i = 1; i < 5; i++) {
            expect(NONE, policy.observe(i * 1000, i, i * 10, "gpu-next", "no", true));
            expect(NONE, policy.observe(i * 1000, i, i * 10, "gpu-next", "mediacodec", false));
        }
        expect(NONE, gpu(policy, 6, 6, 0));
        expect(NONE, gpu(policy, 7, 7, 6));
        expect(DIRECT, gpu(policy, 8, 8, 13));
        expect(NONE, policy.observe(9000, 8, 0, "mediacodec_embed", "mediacodec", true));
        expect(RESTORE_GPU, policy.observe(13000, 8, 0, "mediacodec_embed", "mediacodec", true));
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
        System.out.println("TV output verified for stable playback, drops, seeks, pause, recovery and a new title");
    }
}
