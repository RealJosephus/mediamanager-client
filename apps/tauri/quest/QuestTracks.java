// SPDX-License-Identifier: GPL-3.0-or-later
package dev.mediamanager.playback;

/** Session choices outlive individual players. Only the current player owns the ID assigned by sub-add. */
final class QuestTracks {
    static final int SIDECAR = -2;

    interface Sidecar {
        int load(long player, long revision);
    }

    private final Sidecar sidecar;
    private int audio, subtitle, attached;
    private boolean spatial;

    QuestTracks(int audio, int subtitle, Sidecar sidecar) {
        this.audio = audio;
        this.sidecar = subtitle > 0 ? sidecar : null;
        this.subtitle = this.sidecar == null ? subtitle : SIDECAR;
    }

    int audio() { return audio; }

    int beginDecoder(boolean spatial) {
        this.spatial = spatial;
        return beginSource();
    }

    int beginSource() {
        attached = 0;
        return spatial && subtitle > 0 ? subtitle : 0;
    }

    boolean availableSidecar() { return spatial && sidecar != null && attached == 0; }

    boolean isSidecar(int id) { return attached > 0 && attached == id; }

    void restore(long player, long revision) {
        if (subtitle == SIDECAR && availableSidecar()) attached = sidecar.load(player, revision);
    }

    void choose(long player, long revision, boolean caption, int id) {
        if (caption && id == SIDECAR && availableSidecar()) {
            attached = sidecar.load(player, revision);
        } else {
            PlaybackSurface.chooseTrack(player, revision, caption, id);
        }
        // Never replace a working preference if the decoder rejected a stale selection.
        if (caption) subtitle = isSidecar(id) ? SIDECAR : id;
        else audio = id;
    }
}
