// SPDX-License-Identifier: GPL-3.0-or-later
package dev.mediamanager.playback;

import android.os.Bundle;
import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

/** Approved control values only. Keep signed subtitle sources out of saved instance state and intents. */
final class SubtitleState {
    int primary, secondary;
    double primaryDelay, secondaryDelay;
    JSONObject layout;

    static SubtitleState read(long player, long revision) {
        try {
            JSONObject state = new JSONObject(PlaybackSurface.trackList(player));
            if (revision <= 0 || state.getLong("revision") != revision)
                throw new IllegalStateException("Media has changed");
            SubtitleState pair = new SubtitleState();
            JSONArray rows = state.getJSONArray("tracks");
            for (int i = 0; i < rows.length(); i++) {
                JSONObject track = rows.getJSONObject(i);
                if (!"subtitle".equals(track.getString("kind"))) continue;
                if (track.optBoolean("selected")) pair.primary = track.getInt("id");
                if (track.optBoolean("selectedSecondary")) pair.secondary = track.getInt("id");
            }
            pair.primaryDelay = state.optDouble("subtitleDelayMs", 0);
            pair.secondaryDelay = state.optDouble("secondarySubtitleDelayMs", 0);
            pair.layout = state.getJSONObject("subtitleLayout");
            return pair;
        } catch (JSONException error) { throw new IllegalStateException("Invalid subtitle state", error); }
    }

    boolean bar() {
        return primary != 0 && secondary != 0 && layout != null && "bar".equals(layout.optString("mode"));
    }

    Bundle save() {
        Bundle values = new Bundle();
        values.putInt("primary", primary);
        values.putInt("secondary", secondary);
        values.putDouble("primaryDelay", primaryDelay);
        values.putDouble("secondaryDelay", secondaryDelay);
        if (layout != null) values.putString("layout", layout.toString());
        return values;
    }

    static SubtitleState from(Bundle values) {
        if (values == null) return null;
        SubtitleState pair = new SubtitleState();
        pair.primary = values.getInt("primary");
        pair.secondary = values.getInt("secondary");
        pair.primaryDelay = values.getDouble("primaryDelay");
        pair.secondaryDelay = values.getDouble("secondaryDelay");
        String layout = values.getString("layout");
        if (layout != null) {
            try { pair.layout = new JSONObject(layout); }
            catch (JSONException error) { throw new IllegalArgumentException("Invalid subtitle layout", error); }
        }
        return pair;
    }

    static int command(long player, long revision, String action, String key, Object value) {
        try {
            JSONObject request = new JSONObject().put("action", action);
            if (key != null) request.put(key, value);
            return PlaybackSurface.controlSubtitles(player, revision, request.toString());
        } catch (JSONException error) { throw new IllegalArgumentException(error); }
    }

    static int attach(long player, long revision, String source, boolean secondary) {
        if (!secondary) return PlaybackSurface.addRemoteSubtitle(player, revision, source, "", "");
        try {
            return PlaybackSurface.controlSubtitles(player, revision, new JSONObject().put("action", "load")
                .put("source", source).put("language", "").put("title", "").toString());
        } catch (JSONException error) { throw new IllegalArgumentException(error); }
    }

    void restoreSettings(long player, long revision) {
        PlaybackSurface.delayTrack(player, revision, true, primaryDelay);
        command(player, revision, "delay", "milliseconds", secondaryDelay);
        if (layout != null) command(player, revision, "layout", "layout", layout);
    }
}
