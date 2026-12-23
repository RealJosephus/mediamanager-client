// SPDX-License-Identifier: GPL-3.0-or-later
package dev.mediamanager.playback;

import android.content.Context;
import android.graphics.Color;
import android.graphics.ImageFormat;
import android.graphics.PixelFormat;
import android.hardware.HardwareBuffer;
import android.media.Image;
import android.media.ImageReader;
import android.media.MediaCodec;
import android.media.MediaCodecInfo;
import android.media.MediaCodecInfo.CodecProfileLevel;
import android.media.MediaCodecList;
import android.media.MediaExtractor;
import android.media.MediaFormat;
import android.os.SystemClock;
import android.util.Log;
import java.io.File;
import java.nio.ByteBuffer;
import org.json.JSONObject;

/** Use MediaCodec for every 10-bit format the device advertises at the actual movie dimensions. */
final class HeadsetCodecTest {
    private static final int WIDTH = 8192, HEIGHT = 4096;
    private static final String TAG = "MM8K";

    static void run(Context context, String codec) throws Exception {
        if (QuestActivity.canUseDirectVideo(new JSONObject()) ||
                QuestActivity.canUseDirectVideo(new JSONObject().put("hardwareDecoder", "no")) ||
                !QuestActivity.canUseDirectVideo(new JSONObject().put("hardwareDecoder", "mediacodec")) ||
                !QuestActivity.canUseDirectVideo(new JSONObject().put("hardwareDecoder", "mediacodec-copy")))
            throw new AssertionError("Unexpected headset output selection");
        switch (codec) {
            case "hevc": check(context, codec, MediaFormat.MIMETYPE_VIDEO_HEVC, CodecProfileLevel.HEVCProfileMain10); break;
            case "av1": check(context, codec, MediaFormat.MIMETYPE_VIDEO_AV1, CodecProfileLevel.AV1ProfileMain10); break;
            case "vp9": check(context, codec, MediaFormat.MIMETYPE_VIDEO_VP9, CodecProfileLevel.VP9Profile2); break;
            case "h264": check(context, codec, MediaFormat.MIMETYPE_VIDEO_AVC, CodecProfileLevel.AVCProfileHigh10); break;
            default: throw new AssertionError("Unexpected codec " + codec);
        }
        Log.i(TAG, "Finished Android codec inspection");
    }

    private static void check(Context context, String codec, String mime, int profile) throws Exception {
        File movie = new File(context.getFilesDir(), "headset-" + codec + ".mp4");
        if (movie.length() == 0) throw new AssertionError("Missing " + codec + " movie");
        // Do not exclude a decoder that can produce the pictures below their nominal rate.
        MediaFormat query = MediaFormat.createVideoFormat(mime, WIDTH, HEIGHT);
        query.setInteger(MediaFormat.KEY_PROFILE, profile);
        String name = new MediaCodecList(MediaCodecList.REGULAR_CODECS).findDecoderForFormat(query);
        if (name == null) {
            Log.i(TAG, codec + " MediaCodec does not advertise " + query + ". Checking software playback on the headset surface.");
            softwareMovie(movie, codec);
            return;
        }
        MediaExtractor extractor = new MediaExtractor();
        try {
            extractor.setDataSource(movie.getAbsolutePath());
            MediaFormat format = extractor.getTrackFormat(0);
            if (!mime.equals(format.getString(MediaFormat.KEY_MIME)) ||
                    format.getInteger(MediaFormat.KEY_WIDTH) != WIDTH || format.getInteger(MediaFormat.KEY_HEIGHT) != HEIGHT)
                throw new AssertionError("Unexpected extracted format " + format);
            extractor.selectTrack(0);
            try (ImageReader output = ImageReader.newInstance(WIDTH, HEIGHT, ImageFormat.PRIVATE, 2,
                    HardwareBuffer.USAGE_GPU_SAMPLED_IMAGE)) {
                MediaCodec decoder = MediaCodec.createByCodecName(name);
                try {
                    MediaCodecInfo info = decoder.getCodecInfo();
                    Log.i(TAG, codec + " MediaCodec " + name + " hardwareAccelerated=" + info.isHardwareAccelerated());
                    decoder.configure(format, output.getSurface(), null, 0);
                    decoder.start();
                    decode(decoder, extractor, output);
                    decoder.stop();
                    Log.i(TAG, codec + " MediaCodec delivered all 3 pictures in presentation order");
                } finally { decoder.release(); }
            }
        } finally { extractor.release(); }
    }

    private static void softwareMovie(File movie, String codec) throws Exception {
        try (ImageReader output = ImageReader.newInstance(WIDTH, HEIGHT, PixelFormat.RGBX_8888, 3,
                HardwareBuffer.USAGE_GPU_COLOR_OUTPUT | HardwareBuffer.USAGE_CPU_READ_OFTEN)) {
            long player = PlaybackSurface.attach(output.getSurface(), null, true);
            try {
                QuestActivity.configureVideo(player, WIDTH, HEIGHT, false, false, false, false, false);
                PlaybackSurface.load(player, movie.getAbsolutePath(), 0, true);
                int[] left = {Color.RED, Color.MAGENTA, Color.YELLOW};
                int[] right = {Color.BLUE, Color.CYAN, Color.GREEN};
                for (int observation = 0; observation <= 3; observation++) {
                    int frame = observation % 3;
                    if (observation > 0) PlaybackSurface.seekTo(player, frame / 60.0);
                    awaitPicture(output, player, codec, frame, left[frame], right[frame]);
                }
                Log.i(TAG, codec + " gpu-next displayed all three full-size pictures and restored the first");
            } finally { PlaybackSurface.release(player); }
        }
    }

    private static void awaitPicture(ImageReader output, long player, String codec, int frame, int left, int right)
            throws Exception {
        long deadline = SystemClock.uptimeMillis() + 30000;
        int a = 0, b = 0;
        while (SystemClock.uptimeMillis() < deadline) {
            try (Image image = output.acquireLatestImage()) {
                if (image != null) {
                    if (image.getWidth() != WIDTH || image.getHeight() != HEIGHT)
                        throw new AssertionError("Unexpected headset output size");
                    Image.Plane plane = image.getPlanes()[0];
                    a = ProjectionActivity.pixel(plane, WIDTH / 4, HEIGHT / 2);
                    b = ProjectionActivity.pixel(plane, 3 * WIDTH / 4, HEIGHT / 2);
                    if (ProjectionActivity.near(a, left) && ProjectionActivity.near(b, right)) {
                        JSONObject stats = new JSONObject(PlaybackSurface.info(player));
                        if (!"gpu-next".equals(stats.optString("output")) || !"no".equals(stats.optString("hardwareDecoder"))
                                || QuestActivity.canUseDirectVideo(stats) || stats.optInt("width") != WIDTH ||
                                stats.optInt("height") != HEIGHT || !codec.equals(stats.optString("videoCodec")))
                            throw new AssertionError(stats);
                        Log.i(TAG, codec + " picture " + frame + " eyes " + Integer.toHexString(a) + " " + Integer.toHexString(b));
                        return;
                    }
                }
            }
            SystemClock.sleep(10);
        }
        throw new AssertionError(codec + " missing 8K picture " + frame + " eyes " + Integer.toHexString(a) + " " +
                Integer.toHexString(b) + " " + PlaybackSurface.snapshot(player) + " " + PlaybackSurface.info(player));
    }

    private static void decode(MediaCodec decoder, MediaExtractor extractor, ImageReader output) {
        long deadline = SystemClock.uptimeMillis() + 30000;
        boolean sentEnd = false;
        int pictures = 0;
        MediaCodec.BufferInfo info = new MediaCodec.BufferInfo();
        while (SystemClock.uptimeMillis() < deadline) {
            if (!sentEnd) {
                int input = decoder.dequeueInputBuffer(10000);
                if (input >= 0) {
                    ByteBuffer data = decoder.getInputBuffer(input);
                    int size = extractor.readSampleData(data, 0);
                    if (size < 0) {
                        decoder.queueInputBuffer(input, 0, 0, 0, MediaCodec.BUFFER_FLAG_END_OF_STREAM);
                        sentEnd = true;
                    } else {
                        decoder.queueInputBuffer(input, 0, size, extractor.getSampleTime(), 0);
                        extractor.advance();
                    }
                }
            }
            int index = decoder.dequeueOutputBuffer(info, 10000);
            if (index < 0) continue;
            if (info.size > 0) {
                long pts = info.presentationTimeUs;
                if (Math.abs(pts - pictures * 1000000L / 60) > 1)
                    throw new AssertionError("Unexpected presentation time " + pts + " for picture " + pictures);
                decoder.releaseOutputBuffer(index, pts * 1000);
                verifyBuffer(output, deadline, pts);
                pictures++;
            } else decoder.releaseOutputBuffer(index, false);
            if ((info.flags & MediaCodec.BUFFER_FLAG_END_OF_STREAM) != 0) {
                if (pictures != 3) throw new AssertionError("Received " + pictures + " pictures");
                return;
            }
        }
        throw new AssertionError("MediaCodec timed out after " + pictures + " pictures");
    }

    private static void verifyBuffer(ImageReader output, long deadline, long pts) {
        while (SystemClock.uptimeMillis() < deadline) {
            try (Image image = output.acquireNextImage()) {
                if (image != null) {
                    if (image.getWidth() != WIDTH || image.getHeight() != HEIGHT || image.getTimestamp() != pts * 1000)
                        throw new AssertionError("Incorrect 8K output geometry or timestamp " + image.getTimestamp());
                    Log.i(TAG, "Verified decoder surface timeUs=" + pts);
                    return;
                }
            }
            SystemClock.sleep(4);
        }
        throw new AssertionError("No 8K decoder buffer at " + pts);
    }
}
