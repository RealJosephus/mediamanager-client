// SPDX-License-Identifier: GPL-3.0-or-later
package dev.mediamanager.playback;

import android.os.Bundle;
import org.json.JSONException;
import org.json.JSONObject;

/** Source ids survive decoder changes. Each negative id identifies one of the
 * two granted sidecars, even after the viewer swaps the subtitle slots. */
final class QuestTracks {
    static final int SIDECAR = -2;

    interface Sidecar {
        int load(long player, long revision, boolean secondary);
    }

    private final Sidecar[] sidecars;
    private final int[] attached = new int[2];
    private int audio;
    private SubtitleState pair;
    private boolean spatial;

    QuestTracks(int audio, int subtitle, Sidecar sidecar) {
        this(audio, subtitle, 0, null, 0, sidecar, null);
    }

    QuestTracks(int audio, int subtitle, int secondary, Bundle saved, double delay, Sidecar first, Sidecar second) {
        this.audio = audio;
        this.sidecars = new Sidecar[] { subtitle > 0 ? first : null, secondary > 0 ? second : null };
        pair = SubtitleState.from(saved);
        if (pair == null) { pair = new SubtitleState(); pair.primaryDelay = delay; }
        pair.primary = sidecars[0] == null ? subtitle : SIDECAR;
        pair.secondary = sidecars[1] == null ? secondary : SIDECAR - 1;
    }

    int audio() { return audio; }
    SubtitleState state() { return pair; }
    Bundle save() { return spatial ? pair.save() : null; }
    boolean bar() { return spatial && pair.bar(); }

    int beginDecoder(boolean spatial) {
        this.spatial = spatial;
        return beginSource();
    }

    int beginSource() {
        attached[0] = attached[1] = 0;
        return spatial && pair.primary > 0 ? pair.primary : 0;
    }

    boolean availableSidecar(int n) { return spatial && sidecars[n] != null && attached[n] == 0; }

    int stableId(int id) {
        for (int n = 0; n < attached.length; n++)
            if (id > 0 && attached[n] == id) return SIDECAR - n;
        return id;
    }

    void restore(long player, long revision) {
        if (!spatial) return;
        if (pair.primary <= SIDECAR) apply(player, revision, false, pair.primary);
        if (pair.secondary != 0) apply(player, revision, true, pair.secondary);
        pair.restoreSettings(player, revision);
        refresh(player, revision);
    }

    private void refresh(long player, long revision) {
        SubtitleState current = SubtitleState.read(player, revision);
        current.primary = stableId(current.primary);
        current.secondary = stableId(current.secondary);
        pair = current;
    }

    private void apply(long player, long revision, boolean secondary, int id) {
        if (id <= SIDECAR) {
            int n = SIDECAR - id;
            if (availableSidecar(n)) {
                attached[n] = sidecars[n].load(player, revision, secondary);
                return;
            }
            id = attached[n];
            if (id <= 0) throw new IllegalStateException("Subtitle unavailable");
        }
        if (secondary) SubtitleState.command(player, revision, "select", "id", id);
        else PlaybackSurface.chooseTrack(player, revision, true, id);
    }

    void choose(long player, long revision, boolean caption, boolean secondary, int id) {
        if (caption) {
            apply(player, revision, secondary, id);
            refresh(player, revision);
        } else {
            PlaybackSurface.chooseTrack(player, revision, false, id);
            audio = id;
        }
    }

    void swap(long player, long revision) {
        SubtitleState.command(player, revision, "swap", null, null);
        refresh(player, revision);
    }

    void delay(long player, long revision, boolean secondary, double value) {
        value = Math.max(-100000, Math.min(100000, value));
        if (secondary) SubtitleState.command(player, revision, "delay", "milliseconds", value);
        else PlaybackSurface.delayTrack(player, revision, true, value);
        refresh(player, revision);
    }

    void layout(long player, long revision, String key, Object value) {
        try {
            JSONObject layout = new JSONObject(pair.layout.toString()).put(key, value);
            SubtitleState.command(player, revision, "layout", "layout", layout);
            refresh(player, revision);
        } catch (JSONException error) { throw new IllegalArgumentException(error); }
    }
}
