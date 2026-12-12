// SPDX-License-Identifier: GPL-3.0-or-later
package dev.mediamanager.playback;

import java.util.ArrayList;
import java.util.List;

/** Codec permission and the IEC 61937 carrier are separate capabilities of the route. */
final class AndroidAudioPolicy {
    interface Route {
        boolean accepts(String codec);
        boolean carrier(int rate, int channels);
    }

    static String codecs(int api, Route route) {
        if (api < 24 || route == null) return "";
        List<String> formats = new ArrayList<>();
        boolean stereo = route.carrier(48000, 2);
        boolean highRate = route.carrier(192000, 2);
        // Before Android 12 an IEC 61937 track can only use the stereo channel mask.
        boolean highBandwidth = api >= 31 && route.carrier(192000, 8);
        if (stereo && route.accepts("ac3")) formats.add("ac3");
        if (highRate && route.accepts("eac3")) formats.add("eac3");
        if (stereo && route.accepts("dts")) {
            formats.add("dts");
            // DTS-HD HRA uses a stereo carrier and MA uses 7.1. Preserve the core on older receivers.
            if (highRate && highBandwidth && route.accepts("dts-hd")) formats.add("dts-hd");
        }
        if (highBandwidth && route.accepts("truehd")) formats.add("truehd");
        StringBuilder list = new StringBuilder();
        for (String codec : formats) {
            if (list.length() != 0) list.append(',');
            list.append(codec);
        }
        return list.toString();
    }
}
