package dev.mediamanager.playback;

import java.util.Arrays;
import java.util.List;

public final class AndroidAudioPolicyTest {
    private static AndroidAudioPolicy.Route route(boolean stereo, boolean fast, boolean surround, String... devices) {
        List<String> codecs = Arrays.asList(devices);
        return new AndroidAudioPolicy.Route() {
            @Override public boolean accepts(String codec) { return codecs.contains(codec); }
            @Override public boolean carrier(int rate, int channels) {
                if (channels == 8) return rate == 192000 && surround;
                if (channels != 2) throw new AssertionError(channels);
                return rate == 192000 ? fast : rate == 48000 && stereo;
            }
        };
    }

    private static void expect(String expected, int api, AndroidAudioPolicy.Route route) {
        String actual = AndroidAudioPolicy.codecs(api, route);
        if (!expected.equals(actual)) throw new AssertionError("Expected " + expected + ", got " + actual);
    }

    public static void main(String[] args) {
        String[] codecs = {"ac3", "eac3", "dts", "dts-hd", "truehd"};
        AndroidAudioPolicy.Route receiver = route(true, true, true, codecs);
        expect("", 23, receiver);
        expect("ac3,eac3,dts", 24, receiver);
        expect("ac3,eac3,dts", 30, receiver);
        expect("ac3,eac3,dts,dts-hd,truehd", 31, receiver);
        expect("ac3,eac3,dts,dts-hd,truehd", 36, receiver);
        expect("ac3,dts", 36, route(true, false, false, codecs));
        expect("dts", 34, route(true, true, false, "dts", "dts-hd"));
        expect("eac3", 34, route(false, true, true, "eac3", "dts-hd"));
        expect("", 36, route(true, true, true));
        expect("", 36, route(false, false, false, codecs));
        expect("", 36, null);
    }
}
