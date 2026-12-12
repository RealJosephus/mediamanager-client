// SPDX-License-Identifier: GPL-3.0-or-later
package dev.mediamanager.playback;

import android.graphics.Color;
import android.graphics.SurfaceTexture;
import android.media.Image;
import android.os.Handler;
import android.os.Looper;
import android.os.SystemClock;
import android.util.Log;
import android.view.Surface;
import java.io.File;
import java.nio.ByteBuffer;
import java.util.Arrays;
import java.util.concurrent.atomic.AtomicBoolean;
import org.json.JSONObject;
import static android.opengl.GLES11Ext.GL_TEXTURE_EXTERNAL_OES;
import static android.opengl.GLES20.*;

/** Read the movie's actual Android buffer using the subimages selected for each eye. */
final class EyeLayerTest {
    static { System.loadLibrary("zipdepth_fixture"); }

    private static native int[] rectangles(int width, int height, int packing, int projection, boolean swap);

    private static int[] rects(int width, int height, int packing, int projection, boolean swap) {
        int[] result = rectangles(width, height, packing, projection, swap);
        if (result == null) throw new AssertionError("Invalid headset layer list");
        return result;
    }

    private static int expected(int eye, boolean swap, boolean sought) {
        if ((eye == 0) != swap) return sought ? Color.MAGENTA : Color.RED;
        return sought ? Color.CYAN : Color.BLUE;
    }

    static void panorama(Image frame, int packing, boolean sought) {
        for (boolean swap : new boolean[]{false, true}) {
            int[] r = rects(frame.getWidth(), frame.getHeight(), packing, ProjectionMesh.FISHEYE, swap);
            for (int eye = 0; eye < 2; eye++) {
                int i = eye * 4;
                // ImageReader rows start at the top. GLES rectangles start at the bottom.
                int x = r[i] + r[i + 2] / 2, y = frame.getHeight() - r[i + 1] - r[i + 3] / 2;
                int color = ProjectionActivity.pixel(frame.getPlanes()[0], x, y);
                if (!ProjectionActivity.near(color, expected(eye, swap, sought)))
                    throw new AssertionError("Incorrect eye in the projected image " + Arrays.toString(r));
            }
        }
    }

    private static void shader(int program, int type, String source) {
        int handle = glCreateShader(type);
        try {
            glShaderSource(handle, source);
            glCompileShader(handle);
            int[] ok = new int[1];
            glGetShaderiv(handle, GL_COMPILE_STATUS, ok, 0);
            if (ok[0] == 0) throw new AssertionError(glGetShaderInfoLog(handle));
            glAttachShader(program, handle);
        } finally { glDeleteShader(handle); }
    }

    static void run(ProjectionActivity activity) throws Exception {
        int program = glCreateProgram();
        try {
            shader(program, GL_VERTEX_SHADER, "void main(){ gl_Position=vec4(0.,0.,0.,1.); gl_PointSize=1.; }");
            shader(program, GL_FRAGMENT_SHADER, "#extension GL_OES_EGL_image_external : require\n" +
                "precision highp float; uniform samplerExternalOES movie; uniform mat4 transform; uniform vec2 point;" +
                "void main(){ gl_FragColor=texture2D(movie,(transform*vec4(point,0.,1.)).xy); }");
            glLinkProgram(program);
            int[] ok = new int[1];
            glGetProgramiv(program, GL_LINK_STATUS, ok, 0);
            if (ok[0] == 0) throw new AssertionError(glGetProgramInfoLog(program));
            glUseProgram(program);
            glViewport(0, 0, 1, 1);
            glActiveTexture(GL_TEXTURE0);
            glUniform1i(glGetUniformLocation(program, "movie"), 0);
            String[] files = {"lens-sbs.mp4", "lens-hsbs.mp4", "lens-tab.mp4", "lens-htab.mp4"};
            for (int packing = 1; packing <= files.length; ++packing) {
                play(program, activity.movieFile(files[packing - 1]), packing == 1 ? 512 : 256, packing == 3 ? 512 : 256, packing);
            }
            Log.i("MMProjection", "Verified direct stereo subimages in all four layouts and projections");
        } finally { glUseProgram(0); glDeleteProgram(program); }
    }

    private static void play(int program, File file, int width, int height, int packing) throws Exception {
        int[] texture = new int[1];
        glGenTextures(1, texture, 0);
        glBindTexture(GL_TEXTURE_EXTERNAL_OES, texture[0]);
        glTexParameteri(GL_TEXTURE_EXTERNAL_OES, GL_TEXTURE_MIN_FILTER, GL_LINEAR);
        glTexParameteri(GL_TEXTURE_EXTERNAL_OES, GL_TEXTURE_MAG_FILTER, GL_LINEAR);
        glTexParameteri(GL_TEXTURE_EXTERNAL_OES, GL_TEXTURE_WRAP_S, GL_CLAMP_TO_EDGE);
        glTexParameteri(GL_TEXTURE_EXTERNAL_OES, GL_TEXTURE_WRAP_T, GL_CLAMP_TO_EDGE);
        SurfaceTexture buffer = new SurfaceTexture(texture[0]);
        buffer.setDefaultBufferSize(width, height);
        AtomicBoolean available = new AtomicBoolean();
        buffer.setOnFrameAvailableListener(ignored -> available.set(true), new Handler(Looper.getMainLooper()));
        Surface output = new Surface(buffer);
        try {
            long player = PlaybackSurface.attach(output, null, true);
            try {
                QuestActivity.configureVideo(player, width, height, false, false, false, false, true);
                PlaybackSurface.load(player, file.getAbsolutePath(), 0.5, true);
                float[] matrix = new float[16];
                int point = glGetUniformLocation(program, "point");
                ByteBuffer pixel = ByteBuffer.allocateDirect(4);
                for (double position : new double[]{0.5, 2.5, 0.75}) {
                    if (position != 0.5) PlaybackSurface.seekTo(player, position);
                    long deadline = SystemClock.uptimeMillis() + 12000;
                    int[] colors = new int[4];
                    boolean ready = false;
                    while (!ready && SystemClock.uptimeMillis() < deadline) {
                        if (!available.getAndSet(false)) { SystemClock.sleep(5); continue; }
                        buffer.updateTexImage();
                        buffer.getTransformMatrix(matrix);
                        glUniformMatrix4fv(glGetUniformLocation(program, "transform"), 1, false, matrix, 0);
                        ready = true;
                        // Flat, curved, 180 and 360 all take the decoder's packed surface.
                        for (int projection = 0; ready && projection < 4; ++projection) {
                            for (boolean swap : new boolean[]{false, true}) {
                                int[] r = rects(width, height, packing, projection, swap);
                                for (int eye = 0; eye < 2; eye++) {
                                    int i = 4 * eye;
                                    colors[eye] = sample(pixel, point, (r[i] + r[i + 2] * 0.5f) / width,
                                        (r[i + 1] + r[i + 3] * 0.5f) / height);
                                    // The off-centre markers also expose an upside-down source within an eye.
                                    colors[2 + eye] = sample(pixel, point, (r[i] + r[i + 2] * (177f / 256)) / width,
                                        (r[i + 1] + r[i + 3] * (198f / 256)) / height);
                                    ready &= ProjectionActivity.near(colors[eye], expected(eye, swap, position > 2))
                                        && ProjectionActivity.near(colors[2 + eye], (eye == 0) != swap ? Color.GREEN : Color.YELLOW);
                                }
                                if (!ready) break;
                            }
                        }
                    }
                    JSONObject stats = new JSONObject(PlaybackSurface.info(player));
                    if (!ready || !"mediacodec_embed".equals(stats.optString("output")) ||
                            !"mediacodec".equals(stats.optString("hardwareDecoder")))
                        throw new AssertionError(file + " at " + position + " colors=" + Arrays.toString(colors) + " " + stats);
                    Log.i("MMProjection", file.getName() + " at " + position + " including swap " + Arrays.toString(colors));
                }
            } finally { PlaybackSurface.release(player); }
        } finally {
            buffer.setOnFrameAvailableListener(null);
            output.release();
            buffer.release();
            glDeleteTextures(1, texture, 0);
        }
    }

    private static int sample(ByteBuffer pixel, int point, float x, float y) {
        glUniform2f(point, x, y);
        glDrawArrays(GL_POINTS, 0, 1);
        glReadPixels(0, 0, 1, 1, GL_RGBA, GL_UNSIGNED_BYTE, pixel);
        if (glGetError() != GL_NO_ERROR) throw new AssertionError("Could not read the external texture");
        return Color.rgb(pixel.get(0) & 255, pixel.get(1) & 255, pixel.get(2) & 255);
    }
}
