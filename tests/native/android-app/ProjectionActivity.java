package dev.mediamanager.playback;

import android.app.Activity;
import android.content.Context;
import android.graphics.Color;
import android.graphics.ImageFormat;
import android.graphics.PixelFormat;
import android.hardware.DataSpace;
import android.hardware.HardwareBuffer;
import android.hardware.SyncFence;
import android.media.Image;
import android.media.ImageReader;
import android.media.MediaPlayer;
import android.opengl.EGLConfig;
import android.opengl.EGLContext;
import android.opengl.EGLDisplay;
import android.opengl.EGLSurface;
import android.opengl.GLES30;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.os.SystemClock;
import android.util.Log;
import java.io.File;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.nio.ByteBuffer;
import java.time.Duration;
import java.util.Arrays;
import org.json.JSONObject;
import static android.opengl.EGL14.*;

/** Compares decoded circular and cubemap movies against independently authored spherical directions. */
public final class ProjectionActivity extends Activity {
    // The full-resolution decoder owns an ImageReader, independent of the
    // activity window. Keep exactly one inspection across window recreation.
    private static final class Inspection {
        private final Handler main = new Handler(Looper.getMainLooper());
        private ProjectionActivity owner;
        private boolean completed;

        void start(Context application, String codec) {
            new Thread(() -> {
                Log.i("MM8K", "Starting Android codec inspection " + codec);
                try { HeadsetCodecTest.run(application, codec); }
                catch (Exception error) { throw new IllegalStateException(error); }
                main.post(() -> {
                    completed = true;
                    if (owner != null) owner.finish();
                });
            }, "Headset codec inspection").start();
        }
    }

    private Inspection inspection;

    @Override public Object onRetainNonConfigurationInstance() {
        return inspection;
    }

    @Override protected void onDestroy() {
        if (inspection != null && inspection.owner == this) inspection.owner = null;
        super.onDestroy();
    }

    @Override public void onCreate(Bundle state) {
        super.onCreate(state);
        if (getIntent().hasExtra("eightK")) {
            inspection = (Inspection) getLastNonConfigurationInstance();
            if (inspection != null) {
                inspection.owner = this;
                Log.i("MM8K", "Reattached to Android codec inspection");
                if (inspection.completed) finish();
                return;
            }
            if (state != null) throw new IllegalStateException("Lost the running codec inspection");
            inspection = new Inspection();
            inspection.owner = this;
            inspection.start(getApplicationContext(), getIntent().getStringExtra("eightK"));
            if (getIntent().getBooleanExtra("recreate", false)) {
                getWindow().getDecorView().post(() -> {
                    if (!isFinishing() && !isDestroyed()) recreate();
                });
            }
            return;
        }
        new Thread(() -> {
            try { exercise(); runOnUiThread(this::finish); }
            catch (Exception error) { throw new IllegalStateException(error); }
        }, "Panorama playback test").start();
    }

    private void exercise() throws Exception {
        if (getIntent().getBooleanExtra("metadata", false)) {
            verifyMetadata("right-first.mkv", "sbs2r", null);
            verifyMetadata("top-first.mp4", "ab2l", null);
            for (String extension : new String[]{".mp4", ".mkv"}) {
                verifyMetadata("sphere" + extension, null, "equirectangular");
                verifyMetadata("half" + extension, null, "half-equirectangular");
                verifyMetadata("partial" + extension, null, "partial-equirectangular");
                verifyMetadata("cube" + extension, null, "cubemap");
            }
            verifyMetadata("apple-half.mp4", null, "half-equirectangular");
            verifyMetadata("apple-fisheye.mp4", null, "fisheye");
            verifyMetadata("cube-unknown.mkv", null, "unknown");
            Log.i("MMProjection", "Verified all 13 container layouts");
            return;
        }
        if (getIntent().getBooleanExtra("dolby", false)) {
            int[][] five = dolbyMovie("dolby-5.mp4", 5);
            int[][] eight = dolbyMovie("dolby-8-1.mp4", 8);
            for (int i = 0; i < five.length; ++i) {
                double error = meanDifference(five[i], eight[i]);
                Log.i("MMProjection", "Dolby Vision profile 5 vs 8.1 mean RGB error " + error);
                if (error > 12) throw new AssertionError("Incompatible colors after Dolby Vision mapping");
            }
            Log.i("MMProjection", "Dolby Vision movies released");
            return;
        }
        if (getIntent().getBooleanExtra("compute", false)) {
            QuestProjectionTest.main(new String[0]);
            Log.i("MMProjection", "Verified lens calibration and projection meshes on Android");
            verifyDecoderBuffers();
            Log.i("MMProjection", "Released sampled decoder buffers");
            return;
        }
        EGLDisplay display = eglGetDisplay(EGL_DEFAULT_DISPLAY);
        int[] scratch = new int[1];
        if (!eglInitialize(display, scratch, 0, scratch, 0)) throw new AssertionError("EGL initialization failed");
        EGLConfig[] configs = new EGLConfig[1];
        int[] attributes = {EGL_RENDERABLE_TYPE, 0x40, EGL_SURFACE_TYPE, EGL_PBUFFER_BIT | EGL_WINDOW_BIT,
            EGL_RED_SIZE, 8, EGL_GREEN_SIZE, 8, EGL_BLUE_SIZE, 8, EGL_ALPHA_SIZE, 8, EGL_NONE};
        if (!eglChooseConfig(display, attributes, 0, configs, 0, 1, scratch, 0) || scratch[0] != 1)
            throw new AssertionError("No OpenGL ES 3 surface configuration");
        EGLContext context = eglCreateContext(display, configs[0], EGL_NO_CONTEXT, new int[]{EGL_CONTEXT_CLIENT_VERSION, 3, EGL_NONE}, 0);
        EGLSurface pbuffer = eglCreatePbufferSurface(display, configs[0], new int[]{EGL_WIDTH, 16, EGL_HEIGHT, 16, EGL_NONE}, 0);
        try {
            if (!eglMakeCurrent(display, pbuffer, pbuffer, context)) throw new AssertionError("No test EGL context");
            if (getIntent().getBooleanExtra("eyes", false)) {
                EyeLayerTest.run(this);
                return;
            }
            if (getIntent().getBooleanExtra("hdr", false)) {
                int[] extensions = new int[1];
                GLES30.glGetIntegerv(GLES30.GL_NUM_EXTENSIONS, extensions, 0);
                boolean norm16 = false;
                for (int i = 0; i < extensions[0]; i++)
                    norm16 |= "GL_EXT_texture_norm16".equals(GLES30.glGetStringi(GLES30.GL_EXTENSIONS, i));
                Log.i("MMProjection", GLES30.glGetString(GLES30.GL_RENDERER) + ", normalized 16-bit textures: " + norm16);
                int[] flatPq = null, flatHlg = null;
                for (boolean circular : new boolean[]{false, true}) {
                    int[] pq = verifyHdr("pq", circular);
                    int[] hlg = verifyHdr("hlg", circular);
                    for (int i = 0; i < pq.length; i++) {
                        if (Math.abs(pq[i] - hlg[i]) > 22) throw new AssertionError("The same HDR luminance mapped differently: " +
                            Arrays.toString(pq) + ", " + Arrays.toString(hlg));
                        if (circular && (Math.abs(pq[i] - flatPq[i]) > 5 || Math.abs(hlg[i] - flatHlg[i]) > 5))
                            throw new AssertionError("HDR colors changed through the external texture at component " + i);
                    }
                    if (!circular) { flatPq = pq; flatHlg = hlg; }
                }
                Log.i("MMProjection", "HDR movies released");
                return;
            }
            verify("lens-sbs.mp4", 512, 256, 1, ProjectionMesh.FISHEYE, 180, 0);
            verify("lens-sbs.mp4", 512, 256, 1, ProjectionMesh.FISHEYE, 190, 0);
            verify("lens-hsbs.mp4", 256, 256, 2, ProjectionMesh.FISHEYE, 200, 0);
            verify("lens-tab.mp4", 256, 512, 3, ProjectionMesh.FISHEYE, 220, 0);
            verify("lens-htab.mp4", 256, 256, 4, ProjectionMesh.FISHEYE, 220, 0);
            // Inverse angles at r = hypot(49, 70) / 128, in radians.
            verify("lens-sbs.mp4", 512, 256, 1, ProjectionMesh.FISHEYE, 200, 0, "mkx200", 1.14058452);
            verify("lens-sbs.mp4", 512, 256, 1, ProjectionMesh.FISHEYE, 220, 0, "mkx22", 1.06586833);
            verify("lens-tab.mp4", 256, 512, 3, ProjectionMesh.FISHEYE, 220, 0, "vrca220", 1.00106012);
            verify("lens-hsbs.mp4", 256, 256, 2, ProjectionMesh.FISHEYE, 190, 0, "rf52", 1.10683320);
            verify("cube-sphere.mp4", 384, 256, 0, ProjectionMesh.CUBEMAP, 0, 4);
            verify("strip-sphere.mp4", 128, 768, 0, ProjectionMesh.CUBEMAP_1X6, 0, 0);
            verify("strip-sbs-sphere.mp4", 256, 766, 1, ProjectionMesh.CUBEMAP_1X6, 0, 0);
            verify("eac-sphere.mp4", 384, 256, 0, ProjectionMesh.EAC, 0, 0);
        } finally {
            eglMakeCurrent(display, EGL_NO_SURFACE, EGL_NO_SURFACE, EGL_NO_CONTEXT);
            eglDestroySurface(display, pbuffer);
            eglDestroyContext(display, context);
            eglTerminate(display);
            eglReleaseThread();
        }
        Log.i("MMProjection", "Projected movies released");
        verifyAnamorphicStereo();
        verifyStereo("spatial.mov", false);
        Log.i("MMProjection", "Stereo HEVC movie released");
        verifyStereo("stereo.mkv", true);
        verifyStereo("stereo.ssif", true);
        Log.i("MMProjection", "Stereo MVC movie released");
    }

    private void verifyDecoderBuffers() throws Exception {
        System.loadLibrary("zipdepth_fixture");
        String compute = QuestActivity.computeCapabilities();
        Log.i("MMProjection", compute);
        StringBuilder failures = new StringBuilder();
        if (!compute.contains("FP16 arithmetic ") || !compute.contains("Android hardware buffer extension yes")
                || !compute.contains("sampled buffer 4x4 bound (Vulkan format ") || !compute.endsWith("RGB compute sampler"))
            failures.append("RGBA: ").append(compute).append('\n');
        try (HardwareBuffer rgba = HardwareBuffer.create(32, 16, HardwareBuffer.RGBA_8888, 1,
                HardwareBuffer.USAGE_GPU_SAMPLED_IMAGE | HardwareBuffer.USAGE_GPU_COLOR_OUTPUT)) {
            String bound = QuestActivity.inspectSampleBuffer(rgba);
            Log.i("MMProjection", "Allocated RGBA: " + bound);
            if (!bound.contains("sampled buffer 32x16 bound (Vulkan format 37,") || !bound.endsWith("RGB compute sampler"))
                failures.append("RGBA 32x16: ").append(bound).append('\n');
        }
        File movie = movieFile("tv-pressure.mp4");
        try (ImageReader output = ImageReader.newInstance(1280, 720, ImageFormat.PRIVATE, 3, HardwareBuffer.USAGE_GPU_SAMPLED_IMAGE)) {
            MediaPlayer decoder = new MediaPlayer();
            try {
                decoder.setDataSource(movie.getAbsolutePath());
                decoder.setSurface(output.getSurface());
                decoder.setVolume(0, 0);
                decoder.prepare();
                decoder.start();
                int count = 0;
                long previous = Long.MIN_VALUE, deadline = SystemClock.uptimeMillis() + 15000;
                while (count < 2 && SystemClock.uptimeMillis() < deadline) {
                    try (Image image = output.acquireLatestImage()) {
                        if (image != null) {
                            if (image.getTimestamp() <= previous || image.getPlanes().length != 0
                                    || image.getCropRect().width() != 1280 || image.getCropRect().height() != 720)
                                throw new AssertionError("Unexpected opaque decoder image: " + image.getCropRect());
                            previous = image.getTimestamp();
                            try (HardwareBuffer buffer = image.getHardwareBuffer()) {
                                if (buffer == null) throw new AssertionError("Decoder did not supply a hardware buffer");
                                String bound = QuestActivity.inspectSampleBuffer(buffer);
                                Log.i("MMProjection", "Decoded AVC timestamp " + previous + ", Android format " + buffer.getFormat() +
                                      ", usage " + buffer.getUsage() + ": " + bound);
                                boolean expectsConversion = buffer.getFormat() == ImageFormat.YUV_420_888 || bound.contains("Vulkan format 0,");
                                if (!bound.contains("sampled buffer " + buffer.getWidth() + "x" + buffer.getHeight() + " bound (Vulkan format ")
                                        || !bound.endsWith(expectsConversion ? "YCbCr compute sampler" : "compute sampler"))
                                    failures.append("AVC: ").append(bound).append('\n');
                                try (SyncFence producer = image.getFence()) {
                                    boolean pending = producer.isValid();
                                    Log.i("MMProjection", "Decoder dataspace " + image.getDataSpace() + ", acquire fence present: " + pending);
                                    if (pending && !producer.await(Duration.ofSeconds(2))) throw new AssertionError("AVC producer fence timed out");
                                }
                                verifyTensor(sampleTensor(buffer, image.getDataSpace()));
                                if (count == 0) verifyTensor(sampleTensor(buffer, DataSpace.DATASPACE_BT709));
                                count++;
                            }
                        }
                    }
                    Thread.sleep(12);
                }
                if (count != 2) throw new AssertionError("Received " + count + " opaque AVC frames");
            } finally { decoder.release(); }
        }
        if (failures.length() != 0) throw new AssertionError(failures.toString());
    }

    private static native float[] sampleTensor(HardwareBuffer buffer, int dataspace);

    private static void verifyTensor(float[] rgb) {
        int[] reference = {254, 0, 0, 31, 63, 159, 0, 254, 0, 128, 128, 128, 0, 0, 254};
        if (rgb == null || rgb.length != 3 * reference.length) throw new AssertionError("Missing Vulkan RGB tensor");
        Log.i("MMProjection", "512x288 planar RGB samples: " + Arrays.toString(rgb));
        for (int i = 0; i < rgb.length; i++) {
            float value = rgb[i];
            if (!(value >= 0 && value <= 1 && Math.abs(255 * value - reference[i % reference.length]) <= 6))
                throw new AssertionError("Wrong video color in planar RGB component " + i + ": " + value);
        }
    }

    File movieFile(String name) throws Exception {
        File movie = new File(getCacheDir(), name);
        try (InputStream input = getAssets().open(name); FileOutputStream file = new FileOutputStream(movie)) {
            byte[] data = new byte[16384];
            int count;
            while ((count = input.read(data)) != -1) file.write(data, 0, count);
        }
        return movie;
    }

    private void verify(String name, int width, int height, int packing, int projection, int field, int padding) throws Exception {
        verify(name, width, height, packing, projection, field, padding, null, Math.toRadians(field / 2.0) * Math.hypot(49, 70) / 128);
    }

    private void verify(String name, int width, int height, int packing, int projection, int field, int padding,
                        String lens, double angle) throws Exception {
        File movie = movieFile(name);
        if (lens != null) name += " " + lens;
        int[] size = ProjectionMesh.outputSize(width, height, packing, projection);
        try (ImageReader output = ImageReader.newInstance(size[0], size[1], PixelFormat.RGBA_8888, 3,
                 HardwareBuffer.USAGE_GPU_COLOR_OUTPUT | HardwareBuffer.USAGE_CPU_READ_OFTEN);
             PanoramaRenderer renderer = new PanoramaRenderer(getAssets(), output.getSurface(), width, height, packing, projection, field, padding, lens)) {
            long player = PlaybackSurface.attach(renderer.input(), null, true);
            try {
                PlaybackSurface.videoOutput(player, true);
                PlaybackSurface.load(player, movie.getAbsolutePath(), 0.5, true);
                boolean cubemap = projection != ProjectionMesh.FISHEYE;
                sample(name, player, renderer, output, packing, field, cubemap, false, angle);
                PlaybackSurface.seekTo(player, 2.5);
                sample(name, player, renderer, output, packing, field, cubemap, true, angle);
                if (projection == ProjectionMesh.CUBEMAP_1X6) {
                    PlaybackSurface.seekTo(player, 0.5);
                    sample(name, player, renderer, output, packing, field, cubemap, false, angle);
                }
            } finally { PlaybackSurface.release(player); }
        }
    }

    private static void sample(String name, long player, PanoramaRenderer renderer, ImageReader output,
                               int packing, int field, boolean cubemap, boolean sought, double angle) throws Exception {
        int otherX = packing == 1 || packing == 2 ? 256 : 0, otherY = packing == 3 || packing == 4 ? 256 : 0;
        // Project the known marker at (177, 58) forward from the original circular image.
        // The production mesh goes in the opposite direction, from longitude/latitude to the lens.
        double radius = Math.hypot(49, 70);
        double longitude = Math.atan2(49 / radius * Math.sin(angle), Math.cos(angle));
        double latitude = Math.asin(70 / radius * Math.sin(angle));
        int upperX = (int)(128 + longitude * (field == 180 ? 256 : 128) / Math.PI);
        int upperY = (int)(128 - latitude * 256 / Math.PI);
        int border = field == 180 ? 0 : (int)(128 - field * 128.0 / 360);
        int[][] points = cubemap
            ? new int[][] {{192, 128, sought ? Color.MAGENTA : Color.RED}, {96, 128, Color.BLUE}, {288, 128, Color.GREEN},
                {10, 128, Color.YELLOW}, {374, 128, Color.YELLOW}, {224, 43, Color.CYAN}, {154, 210, Color.WHITE},
                {221, 104, Color.rgb(255, 165, 0)}}
            : new int[][] {{128, 128, sought ? Color.MAGENTA : Color.RED}, {otherX + 128, otherY + 128, sought ? Color.CYAN : Color.BLUE},
                {upperX, upperY, Color.GREEN}, {otherX + upperX, otherY + upperY, Color.YELLOW},
                {border + 5, 128, Color.WHITE}, {otherX + border + 5, otherY + 128, Color.WHITE},
                {Math.abs(border - 5), 128, field > 180 ? Color.BLACK : Color.WHITE}};
        int cubeEyes = cubemap && packing == 1 ? 2 : 1;
        int[] actual = new int[points.length * cubeEyes];
        long deadline = SystemClock.elapsedRealtime() + 10000;
        while (SystemClock.elapsedRealtime() < deadline) {
            renderer.present();
            try (Image frame = output.acquireLatestImage()) {
                if (frame != null) {
                    Image.Plane plane = frame.getPlanes()[0];
                    boolean matches = true;
                    for (int i = 0; i < actual.length; i++) {
                        int[] point = points[i % points.length];
                        int x = point[0], y = point[1], expected = point[2];
                        if (cubemap) {
                            int eyeWidth = frame.getWidth() / cubeEyes;
                            boolean right = i >= points.length;
                            if (right && x == 192) expected = sought ? Color.WHITE : Color.CYAN;
                            x = right ? eyeWidth + (383 - x) * eyeWidth / 384 : x * eyeWidth / 384;
                            y = y * frame.getHeight() / 256;
                        } else if (packing == 2) x /= 2;
                        else if (packing == 4) y /= 2;
                        actual[i] = pixel(plane, x, y);
                        if (Math.abs(Color.red(actual[i]) - Color.red(expected)) > 25 ||
                            Math.abs(Color.green(actual[i]) - Color.green(expected)) > 25 ||
                            Math.abs(Color.blue(actual[i]) - Color.blue(expected)) > 25) matches = false;
                    }
                    if (matches) {
                        if (!cubemap) EyeLayerTest.panorama(frame, packing, sought);
                        String info = PlaybackSurface.info(player);
                        if (!info.contains("\"hardwareDecoder\":\"mediacodec\"")) throw new AssertionError(info);
                        Log.i("MMProjection", name + " field=" + field + " sought=" + sought + " pixels=" + Arrays.toString(actual) + " " + info);
                        return;
                    }
                }
            }
            Thread.sleep(8);
        }
        throw new AssertionError(name + " sought=" + sought + " pixels=" + Arrays.toString(actual) + " " + PlaybackSurface.info(player));
    }

    // Read the same fields as the library panel, after an actual picture is visible.
    private void verifyMetadata(String name, String stereo, String projection) throws Exception {
        File movie = movieFile(name);
        try (ImageReader output = ImageReader.newInstance(128, 72, PixelFormat.RGBX_8888, 3,
                 HardwareBuffer.USAGE_GPU_COLOR_OUTPUT | HardwareBuffer.USAGE_CPU_READ_OFTEN)) {
            long player = PlaybackSurface.attach(output.getSurface(), null, true);
            try {
                PlaybackSurface.resize(player, 128, 72);
                PlaybackSurface.load(player, movie.getAbsolutePath(), 0.5, true);
                long deadline = SystemClock.uptimeMillis() + 12000;
                while (SystemClock.uptimeMillis() < deadline) {
                    try (Image image = output.acquireLatestImage()) {
                        if (image != null && near(pixel(image.getPlanes()[0], 64, 36), Color.GREEN)) {
                            JSONObject stats = new JSONObject(PlaybackSurface.info(player));
                            if (stereo != null) {
                                if (!stereo.equals(stats.optString("stereoMode")) ||
                                        !stats.isNull("projection") || !stats.isNull("projectionPose"))
                                    throw new AssertionError(name + " " + stats);
                            } else {
                                org.json.JSONArray pose = stats.getJSONArray("projectionPose");
                                int[] expected = name.startsWith("apple-") ? new int[3] : new int[]{30, -15, 45};
                                if (!projection.equals(stats.optString("projection")) || pose.length() != 3 ||
                                        ("cubemap".equals(projection) ? stats.optInt("cubePadding") != 4 : !stats.isNull("cubePadding")))
                                    throw new AssertionError(name + " " + stats);
                                for (int i = 0; i < 3; ++i)
                                    if (pose.getDouble(i) != expected[i]) throw new AssertionError(name + " " + stats);
                            }
                            Log.i("MMProjection", name + " " + stats);
                            return;
                        }
                    }
                    SystemClock.sleep(10);
                }
                throw new AssertionError(name + " had no decoded image " + PlaybackSurface.info(player));
            } finally { PlaybackSurface.release(player); }
        }
    }

    private void verifyAnamorphicStereo() throws Exception {
        File movie = movieFile("anamorphic.mp4");
        try (ImageReader output = ImageReader.newInstance(256, 144, PixelFormat.RGBX_8888, 3,
                 HardwareBuffer.USAGE_GPU_COLOR_OUTPUT | HardwareBuffer.USAGE_CPU_READ_OFTEN)) {
            long player = PlaybackSurface.attach(output.getSurface(), null, true);
            try {
                QuestActivity.configureVideo(player, 256, 144, false, false, false, false, false);
                PlaybackSurface.load(player, movie.getAbsolutePath(), 0.5, true);
                long deadline = SystemClock.uptimeMillis() + 12000;
                while (SystemClock.uptimeMillis() < deadline) {
                    try (Image image = output.acquireLatestImage()) {
                        if (image != null) {
                            Image.Plane plane = image.getPlanes()[0];
                            if (near(pixel(plane, 64, 72), Color.RED) && near(pixel(plane, 192, 72), Color.BLUE)) {
                                JSONObject stats = new JSONObject(PlaybackSurface.info(player));
                                if (stats.getDouble("pixelAspect") != 2 || !"gpu-next".equals(stats.optString("output")))
                                    throw new AssertionError(stats);
                                for (int y : new int[]{4, 139}) {
                                    for (int x : new int[]{4, 123, 132, 251}) {
                                        if (!near(pixel(plane, x, y), x < 128 ? Color.RED : Color.BLUE))
                                            throw new AssertionError("Unexpected stereo border at " + x + ", " + y);
                                    }
                                }
                                Log.i("MMProjection", "Anamorphic stereo reaches both eye boundaries");
                                return;
                            }
                        }
                    }
                    SystemClock.sleep(10);
                }
                throw new AssertionError("Missing anamorphic frame " + PlaybackSurface.info(player));
            } finally { PlaybackSurface.release(player); }
        }
    }

    private void verifyStereo(String name, boolean mvc) throws Exception {
        Log.i("MMProjection", "Opening stereo movie " + name);
        File movie = movieFile(name);
        if (mvc) verifyPrimaryView(movie);
        // gpu-next presents an opaque EGL window. Its fourth byte is padding, not alpha.
        try (ImageReader output = ImageReader.newInstance(256, 72, PixelFormat.RGBX_8888, 3,
                 HardwareBuffer.USAGE_GPU_COLOR_OUTPUT | HardwareBuffer.USAGE_CPU_READ_OFTEN)) {
            long player = PlaybackSurface.attach(output.getSurface(), null, true);
            try {
                QuestActivity.configureVideo(player, 256, 72, !mvc, mvc, false, false, true);
                PlaybackSurface.load(player, movie.getAbsolutePath(), 0.5, true);
                for (double position : new double[]{0.5, 2.5, 0.75}) {
                    if (position != 0.5) PlaybackSurface.seekTo(player, position);
                    awaitStereo(output, player, position, mvc);
                }
            } finally { PlaybackSurface.release(player); }
        }
    }

    private static void verifyPrimaryView(File movie) throws Exception {
        try (ImageReader output = ImageReader.newInstance(128, 72, PixelFormat.RGBX_8888, 3,
                 HardwareBuffer.USAGE_GPU_COLOR_OUTPUT | HardwareBuffer.USAGE_CPU_READ_OFTEN)) {
            long player = PlaybackSurface.attach(output.getSurface(), null, true);
            try {
                PlaybackSurface.resize(player, 128, 72);
                PlaybackSurface.load(player, movie.getAbsolutePath(), 0.5, true);
                long deadline = SystemClock.uptimeMillis() + 12000;
                while (SystemClock.uptimeMillis() < deadline) {
                    try (Image image = output.acquireLatestImage()) {
                        if (image != null && near(pixel(image.getPlanes()[0], 64, 36), Color.RED)) {
                            JSONObject stats = new JSONObject(PlaybackSurface.info(player));
                            if (stats.optInt("width") != 128 || !stats.isNull("hevcViews")
                                    || !"left-right".equals(stats.optString("mvcViews"))) throw new AssertionError(stats);
                            Log.i("MMProjection", "Detected MVC while playing the AVC base view " + stats);
                            return;
                        }
                    }
                    Thread.sleep(12);
                }
                throw new AssertionError("Missing AVC base picture " + PlaybackSurface.info(player));
            } finally { PlaybackSurface.release(player); }
        }
    }

    private static void awaitStereo(ImageReader output, long player, double time, boolean mvc) throws Exception {
        String codec = mvc ? "MVC" : "HEVC";
        long deadline = SystemClock.uptimeMillis() + 12000;
        int left = 0, right = 0;
        while (SystemClock.uptimeMillis() < deadline) {
            try (Image image = output.acquireLatestImage()) {
                if (image != null) {
                    Image.Plane plane = image.getPlanes()[0];
                    left = pixel(plane, 64, 36);
                    right = pixel(plane, 192, 36);
                    if (near(left, time < 2 ? Color.RED : Color.MAGENTA) && near(right, time < 2 ? Color.BLUE : Color.CYAN)) {
                        JSONObject stats = new JSONObject(PlaybackSurface.info(player));
                        if (mvc) {
                            // Adjacent pictures use the same eye colors. Read their distinct
                            // luma markers so a late stereo pair cannot pass a seek check.
                            int frame = (int)Math.round(time * 4);
                            for (int eye = 0; eye < 2; ++eye) {
                                int marker = pixel(plane, eye * 128 + 8, 8);
                                int expected = Math.round((24 + 6 * eye + frame * 12 - 16) * 255f / 219);
                                int green = Color.green(marker);
                                if (Math.abs(green - expected) > 5)
                                    throw new AssertionError("Wrong MVC picture at " + time + " eye " + eye +
                                        " expected marker " + expected + " actual " + green + " " + PlaybackSurface.snapshot(player));
                            }
                        }
                        if (!"gpu-next".equals(stats.optString("output")) || !"sbs2l".equals(stats.optString("stereoMode"))
                                || !"left-right".equals(stats.optString(mvc ? "mvcViews" : "hevcViews"))
                                || !stats.isNull(mvc ? "hevcViews" : "mvcViews") || !"no".equals(stats.optString("hardwareDecoder"))
                                || stats.optInt("width") != 256 || stats.optInt("height") != 72) throw new AssertionError(stats);
                        Log.i("MMProjection", "Stereo " + codec + " at " + time + " s: " + Integer.toHexString(left) + ", " + Integer.toHexString(right) + " " + stats);
                        return;
                    }
                }
            }
            Thread.sleep(12);
        }
        throw new AssertionError(codec + " views at " + time + ": " + Integer.toHexString(left) + ", " +
            Integer.toHexString(right) + ", " + PlaybackSurface.snapshot(player) + " " + PlaybackSurface.info(player));
    }

    private static double meanDifference(int[] first, int[] second) {
        long total = 0;
        for (int i = 0; i < first.length; i++) total += Math.abs(first[i] - second[i]);
        return (double)total / first.length;
    }

    private int[][] dolbyMovie(String name, int profile) throws Exception {
        File movie = movieFile(name);
        try (ImageReader output = ImageReader.newInstance(320, 180, PixelFormat.RGBX_8888, 4,
                 HardwareBuffer.USAGE_GPU_COLOR_OUTPUT | HardwareBuffer.USAGE_CPU_READ_OFTEN)) {
            long player = PlaybackSurface.attach(output.getSurface(), null, true);
            try {
                QuestActivity.configureVideo(player, 320, 180, false, false, true, true, true);
                PlaybackSurface.load(player, movie.getAbsolutePath(), 0.5, true);
                int[] first = dolbyFrame(output, player, profile, 0.5);
                // Both Glass Blowing fragments contain 120 pictures at 60 fps.
                PlaybackSurface.seekTo(player, 1.5);
                int[] second = dolbyFrame(output, player, profile, 1.5);
                PlaybackSurface.seekTo(player, 0.5);
                int[] repeat = dolbyFrame(output, player, profile, 0.5);
                double motion = meanDifference(first, second), error = meanDifference(first, repeat);
                Log.i("MMProjection", "Profile " + profile + " picture change " + motion + ", rewind error " + error);
                if (motion < 1 || error > 2) throw new AssertionError("Incorrect Dolby Vision picture after seek");
                return new int[][]{first, second};
            } finally { PlaybackSurface.release(player); }
        }
    }

    private static int[] dolbyFrame(ImageReader output, long player, int profile, double position) throws Exception {
        long deadline = SystemClock.uptimeMillis() + 15000, lastFrame = 0;
        int[] rgb = null;
        while (SystemClock.uptimeMillis() < deadline) {
            try (Image frame = output.acquireLatestImage()) {
                if (frame != null) {
                    Image.Plane plane = frame.getPlanes()[0];
                    int[] samples = new int[40 * 22 * 3];
                    int index = 0;
                    for (int y = 6; y < 180; y += 8) {
                        for (int x = 4; x < 320; x += 8) {
                            int color = pixel(plane, x, y);
                            samples[index++] = Color.red(color);
                            samples[index++] = Color.green(color);
                            samples[index++] = Color.blue(color);
                        }
                    }
                    rgb = samples;
                    lastFrame = SystemClock.uptimeMillis();
                }
            }
            if (rgb != null && SystemClock.uptimeMillis() - lastFrame >= 350) {
                JSONObject clock = new JSONObject(PlaybackSurface.snapshot(player));
                if (clock.optBoolean("paused") && Math.abs(clock.optDouble("time") - position) < 0.05) {
                    JSONObject stats = new JSONObject(PlaybackSurface.info(player));
                    Log.i("MMProjection", "Dolby Vision at " + position + " s " + stats);
                    if (!PlaybackSurface.hasDolbyVision(stats) || stats.optInt("dolbyVisionProfile") != profile
                            || stats.optInt("dolbyVisionLevel") != 5 || !"dolbyvision".equals(stats.optString("colorMatrix"))
                            || !"gpu-next".equals(stats.optString("output")) || !"no".equals(stats.optString("hardwareDecoder")))
                        throw new AssertionError("Missing Dolby Vision metadata " + stats);
                    return rgb;
                }
            }
            Thread.sleep(12);
        }
        throw new AssertionError("Missing Dolby Vision picture at " + position + " " + PlaybackSurface.snapshot(player)
                + " " + PlaybackSurface.info(player));
    }

    private int[] verifyHdr(String curve, boolean circular) throws Exception {
        int size = 160;
        File movie = movieFile("headset-" + curve + ".mp4");
        int format = circular ? PixelFormat.RGBA_8888 : PixelFormat.RGBX_8888;
        try (ImageReader output = ImageReader.newInstance(size, size, format, 3,
                 HardwareBuffer.USAGE_GPU_COLOR_OUTPUT | HardwareBuffer.USAGE_CPU_READ_OFTEN);
             PanoramaRenderer renderer = circular ? new PanoramaRenderer(getAssets(), output.getSurface(), size, size,
                 0, ProjectionMesh.FISHEYE, 180, 0) : null) {
            long player = PlaybackSurface.attach(circular ? renderer.input() : output.getSurface(), null, true);
            try {
                QuestActivity.configureVideo(player, size, size, false, false, true, false, true);
                PlaybackSurface.load(player, movie.getAbsolutePath(), 0.5, true);
                int[] initial = awaitHdr(output, renderer, player, curve, false, false);
                PlaybackSurface.seekTo(player, 2.5);
                int[] reversed = awaitHdr(output, renderer, player, curve, true, false);
                for (int i = 0; i < initial.length; i++) {
                    if (Math.abs(initial[i] - reversed[i]) > 5) throw new AssertionError("HDR level changed after seek");
                }
                PlaybackSurface.seekTo(player, 4.5);
                int[] colors = awaitHdr(output, renderer, player, curve, false, true);
                PlaybackSurface.seekTo(player, 6.5);
                int[] reordered = awaitHdr(output, renderer, player, curve, true, true);
                PlaybackSurface.seekTo(player, 4.5);
                int[] backwards = awaitHdr(output, renderer, player, curve, false, true);
                for (int i = 0; i < colors.length; i++) {
                    if (Math.abs(colors[i] - reordered[i]) > 5 || Math.abs(colors[i] - backwards[i]) > 5)
                        throw new AssertionError("HDR color changed after seek");
                }
                int[] result = Arrays.copyOf(initial, initial.length + colors.length);
                System.arraycopy(colors, 0, result, initial.length, colors.length);
                return result;
            } finally { PlaybackSurface.release(player); }
        }
    }

    private static int[] awaitHdr(ImageReader output, PanoramaRenderer renderer, long player, String curve, boolean reversed,
                                   boolean chromatic) throws Exception {
        long deadline = SystemClock.uptimeMillis() + 12000;
        int[] levels = new int[4];
        int[] rgb = new int[12];
        int[] expectedRgb = null;
        int maxColorError = 0;
        int worstX = 0, worstPixel = 0;
        do {
            if (renderer != null) renderer.present();
            try (Image image = output.acquireLatestImage()) {
                if (image != null) {
                    boolean neutral = true;
                    for (int i = 0; i < levels.length; i++) {
                        int color = pixel(image.getPlanes()[0], 20 + 40 * (reversed ? 3 - i : i), 80);
                        rgb[3 * i] = Color.red(color);
                        rgb[3 * i + 1] = Color.green(color);
                        rgb[3 * i + 2] = Color.blue(color);
                        int gray = Color.green(color);
                        neutral &= Math.max(Math.abs(Color.red(color) - gray), Math.abs(Color.blue(color) - gray)) <= 6;
                        levels[i] = gray;
                    }
                    // A raw 1000-nit PQ signal only reaches code 192 on an 8-bit surface.
                    boolean matches = neutral && levels[0] < 23 && levels[1] > 28 && levels[1] < 145 &&
                            levels[2] > Math.max(140, levels[1] + 30) && levels[3] > Math.max(235, levels[2] + 10);
                    if (chromatic) {
                        int patch = pixel(image.getPlanes()[0], 80, 20);
                        int lit = Color.green(patch);
                        expectedRgb = new int[]{lit, 0, 0, 0, lit, 0, 0, 0, lit, lit, lit, 0};
                        matches = lit > 28 && lit < 145 && Math.abs(Color.red(patch) - lit) <= 6 && Math.abs(Color.blue(patch) - lit) <= 6;
                        for (int x : new int[]{76, 84}) {
                            int gray = pixel(image.getPlanes()[0], x, 20);
                            matches &= Math.abs(Color.red(gray) - lit) <= 6 && Math.abs(Color.green(gray) - lit) <= 6
                                    && Math.abs(Color.blue(gray) - lit) <= 6;
                        }
                        maxColorError = 0;
                        for (int i = 0; i < levels.length; i++) {
                            int x = 20 + 40 * (reversed ? 3 - i : i);
                            for (int dx = -2; dx <= 2; dx += 2) {
                                int sample = pixel(image.getPlanes()[0], x + dx, 80);
                                int error = Math.max(Math.abs(Color.red(sample) - expectedRgb[3 * i]),
                                        Math.max(Math.abs(Color.green(sample) - expectedRgb[3 * i + 1]),
                                                 Math.abs(Color.blue(sample) - expectedRgb[3 * i + 2])));
                                if (error > maxColorError) {
                                    maxColorError = error;
                                    worstX = x + dx;
                                    worstPixel = sample;
                                }
                            }
                        }
                        matches &= maxColorError <= 18;
                    }
                    if (matches) {
                        JSONObject stats = new JSONObject(PlaybackSurface.info(player));
                        if (!curve.equals(stats.optString("transfer")) || !"gpu-next".equals(stats.optString("output")))
                            throw new AssertionError(stats);
                        Log.i("MMProjection", curve + " circular=" + (renderer != null) + " reversed=" + reversed +
                            " SDR RGB=" + Arrays.toString(rgb) + " reference=" + Arrays.toString(expectedRgb) +
                            " max color error=" + maxColorError + " " + stats);
                        return chromatic ? rgb : levels;
                    }
                }
            }
            Thread.sleep(12);
        } while (SystemClock.uptimeMillis() < deadline);
        throw new AssertionError(curve + " reversed=" + reversed + " SDR RGB=" + Arrays.toString(rgb) +
            " expected=" + Arrays.toString(expectedRgb) + " max color error=" + maxColorError + " at x=" + worstX +
            " pixel=" + Integer.toHexString(worstPixel) + " " + PlaybackSurface.info(player));
    }

    static boolean near(int color, int expected) {
        return Math.abs(Color.red(color) - Color.red(expected)) < 32 && Math.abs(Color.green(color) - Color.green(expected)) < 32
            && Math.abs(Color.blue(color) - Color.blue(expected)) < 32;
    }

    static int pixel(Image.Plane plane, int x, int y) {
        ByteBuffer bytes = plane.getBuffer();
        int offset = y * plane.getRowStride() + x * plane.getPixelStride();
        return Color.rgb(bytes.get(offset) & 255, bytes.get(offset + 1) & 255, bytes.get(offset + 2) & 255);
    }
}
