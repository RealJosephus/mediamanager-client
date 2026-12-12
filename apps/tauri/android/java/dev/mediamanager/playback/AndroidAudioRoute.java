// SPDX-License-Identifier: GPL-3.0-or-later
package dev.mediamanager.playback;

import android.content.Context;
import android.media.AudioAttributes;
import android.media.AudioDeviceCallback;
import android.media.AudioDeviceInfo;
import android.media.AudioFormat;
import android.media.AudioManager;
import android.media.AudioTrack;
import android.os.Build;
import android.os.Handler;
import android.os.HandlerThread;
import android.util.Log;

/** Resolve the active media route without using a connected but inactive HDMI receiver. */
final class AndroidAudioRoute extends AudioDeviceCallback implements AutoCloseable {
    private static final AudioAttributes ATTRIBUTES = new AudioAttributes.Builder()
        .setUsage(AudioAttributes.USAGE_MEDIA).setContentType(AudioAttributes.CONTENT_TYPE_MOVIE).build();
    private final AudioManager manager;
    private final HandlerThread thread = new HandlerThread("PlaybackAudioRoute");
    private final Handler handler;
    private final Runnable refresh = this::refresh;
    private volatile String selected = "";
    private String applied;
    private boolean registered;
    private volatile boolean closed;

    AndroidAudioRoute(Context context) {
        manager = (AudioManager) context.getSystemService(Context.AUDIO_SERVICE);
        thread.start();
        handler = new Handler(thread.getLooper());
        try {
            manager.registerAudioDeviceCallback(this, handler);
            registered = true;
        } catch (RuntimeException error) {
            thread.quitSafely();
            Log.w("MMPlayback", "Audio route monitoring unavailable", error);
        }
    }

    // Only the owner of the libmpv handle applies a route. Discovery never touches a retired handle.
    void apply(long player) {
        String codecs = selected;
        if (codecs.equals(applied)) return;
        PlaybackSurface.audioOutput(player, Build.VERSION.SDK_INT >= 34, codecs);
        applied = codecs;
    }

    @Override public void onAudioDevicesAdded(AudioDeviceInfo[] devices) { refresh(); }
    @Override public void onAudioDevicesRemoved(AudioDeviceInfo[] devices) { refresh(); }

    private void refresh() {
        handler.removeCallbacks(refresh);
        if (closed) return;
        try {
            selected = AndroidAudioPolicy.codecs(Build.VERSION.SDK_INT, route());
        } catch (RuntimeException unavailable) {
            selected = "";
            Log.w("MMPlayback", "Using PCM after audio route query failed", unavailable);
        }
        // The user can switch between two connected receivers without a device inventory change.
        if (!closed && Build.VERSION.SDK_INT >= 33) handler.postDelayed(refresh, 2000);
    }

    private AndroidAudioPolicy.Route route() {
        if (Build.VERSION.SDK_INT < 24) return null;
        if (Build.VERSION.SDK_INT >= 33) {
            if (manager.getDirectProfilesForAttributes(ATTRIBUTES).isEmpty()) return null;
            return new Capabilities(null);
        }
        boolean candidate = false;
        for (AudioDeviceInfo device : manager.getDevices(AudioManager.GET_DEVICES_OUTPUTS)) {
            if (digital(device)) { candidate = true; break; }
        }
        if (!candidate) return null;
        // Pre-33 direct-playback queries include *all* connected devices. Identify the
        // actual destination with one short silent media track before consulting it.
        AudioTrack probe = new AudioTrack.Builder().setAudioAttributes(ATTRIBUTES)
            .setAudioFormat(format(AudioFormat.ENCODING_PCM_16BIT, 48000, 2)).build();
        try {
            probe.play();
            if (probe.write(new short[960], 0, 960, AudioTrack.WRITE_NON_BLOCKING) <= 0) return null;
            AudioDeviceInfo device = probe.getRoutedDevice();
            return device != null && digital(device) ? new Capabilities(device.getEncodings()) : null;
        } finally { probe.release(); }
    }

    private static boolean digital(AudioDeviceInfo device) {
        switch (device.getType()) {
            case AudioDeviceInfo.TYPE_HDMI:
            case AudioDeviceInfo.TYPE_HDMI_ARC:
            case AudioDeviceInfo.TYPE_HDMI_EARC:
            case AudioDeviceInfo.TYPE_LINE_DIGITAL:
            case AudioDeviceInfo.TYPE_USB_DEVICE:
            case AudioDeviceInfo.TYPE_USB_HEADSET:
                return true;
            default:
                return false;
        }
    }

    private static int mask(int channels) {
        return channels == 8 ? AudioFormat.CHANNEL_OUT_7POINT1_SURROUND
            : channels == 6 ? AudioFormat.CHANNEL_OUT_5POINT1 : AudioFormat.CHANNEL_OUT_STEREO;
    }

    private static AudioFormat format(int encoding, int rate, int channels) {
        return new AudioFormat.Builder().setEncoding(encoding).setSampleRate(rate).setChannelMask(mask(channels)).build();
    }

    private static final class Capabilities implements AndroidAudioPolicy.Route {
        private final int[] encodings;
        Capabilities(int[] encodings) { this.encodings = encodings; }

        private boolean supports(int encoding, int rate, int channels) {
            if (Build.VERSION.SDK_INT >= 33)
                return (AudioManager.getDirectPlaybackSupport(format(encoding, rate, channels), ATTRIBUTES)
                    & AudioManager.DIRECT_PLAYBACK_BITSTREAM_SUPPORTED) != 0;
            for (int available : encodings) if (available == encoding) return true;
            return false;
        }

        @Override public boolean accepts(String codec) {
            switch (codec) {
                case "ac3": return supports(AudioFormat.ENCODING_AC3, 48000, 6);
                case "eac3": return supports(AudioFormat.ENCODING_E_AC3, 48000, 6);
                case "dts": return supports(AudioFormat.ENCODING_DTS, 48000, 6);
                case "dts-hd": return supports(AudioFormat.ENCODING_DTS_HD, 48000, 8);
                case "truehd": return supports(AudioFormat.ENCODING_DOLBY_TRUEHD, 48000, 8);
                default: return false;
            }
        }

        @Override public boolean carrier(int rate, int channels) {
            return supports(AudioFormat.ENCODING_IEC61937, rate, channels)
                && AudioTrack.getMinBufferSize(rate, mask(channels), AudioFormat.ENCODING_IEC61937) > 0;
        }
    }

    @Override public void close() {
        closed = true;
        handler.removeCallbacks(refresh);
        try {
            if (registered) manager.unregisterAudioDeviceCallback(this);
        } catch (RuntimeException error) {
            Log.w("MMPlayback", "Cannot detach audio device listener", error);
        } finally { thread.quitSafely(); }
    }
}
