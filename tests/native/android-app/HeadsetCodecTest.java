// SPDX-License-Identifier: GPL-3.0-or-later
package dev.mediamanager.playback;

import android.content.Context;
import android.graphics.ImageFormat;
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

/** Use MediaCodec for every 10-bit format the device advertises at the actual movie dimensions. */
final class HeadsetCodecTest {
    private static final int WIDTH = 8192, HEIGHT = 4096;
    private static final String TAG = "MM8K";

    static void run(Context context) throws Exception {
        check(context, "hevc", MediaFormat.MIMETYPE_VIDEO_HEVC, CodecProfileLevel.HEVCProfileMain10);
        check(context, "av1", MediaFormat.MIMETYPE_VIDEO_AV1, CodecProfileLevel.AV1ProfileMain10);
        check(context, "vp9", MediaFormat.MIMETYPE_VIDEO_VP9, CodecProfileLevel.VP9Profile2);
        check(context, "h264", MediaFormat.MIMETYPE_VIDEO_AVC, CodecProfileLevel.AVCProfileHigh10);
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
            Log.i(TAG, codec + " MediaCodec does not advertise " + query + ". Verified by Android libavcodec only.");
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
                    return;
                }
            }
            SystemClock.sleep(4);
        }
        throw new AssertionError("No 8K decoder buffer at " + pts);
    }
}
