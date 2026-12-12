package dev.mediamanager.playback;

import android.content.res.AssetManager;
import android.graphics.SurfaceTexture;
import android.opengl.EGLConfig;
import android.opengl.EGLContext;
import android.opengl.EGLDisplay;
import android.opengl.EGLSurface;
import android.opengl.GLES11Ext;
import android.os.Handler;
import android.os.Looper;
import android.view.Surface;
import java.io.BufferedReader;
import java.io.IOException;
import java.io.InputStreamReader;
import java.nio.charset.StandardCharsets;
import java.nio.ByteBuffer;
import java.nio.ByteOrder;
import java.util.concurrent.atomic.AtomicInteger;
import static android.opengl.EGL14.*;
import static android.opengl.GLES20.*;

/** Maps a hardware decoder's external texture into the OpenXR Android surface on the EGL owner thread. */
final class PanoramaRenderer implements AutoCloseable {
    private final EGLDisplay display = eglGetCurrentDisplay();
    private final EGLContext context = eglGetCurrentContext();
    private final EGLSurface previousDraw = eglGetCurrentSurface(EGL_DRAW), previousRead = eglGetCurrentSurface(EGL_READ);
    private EGLSurface window = EGL_NO_SURFACE;
    private final AtomicInteger pendingFrames = new AtomicInteger();
    private final float[] matrix = new float[16];
    private final int[] buffers = new int[2], texture = new int[1];
    private final int width, height, columns, rows;
    private final float radiusX, radiusY;
    private int program, count, position, mapping, transform, eyeRect, scale;
    private SurfaceTexture decoder;
    private Surface input;
    private boolean presented, closed;

    PanoramaRenderer(AssetManager assets, Surface target, int width, int height, int packing, int projection, float degrees, int padding) {
        this(assets, target, width, height, packing, projection, degrees, padding, null);
    }

    PanoramaRenderer(AssetManager assets, Surface target, int width, int height, int packing, int projection, float degrees, int padding,
                     String lensModel) {
        columns = packing == 1 || packing == 2 ? 2 : 1;
        rows = packing == 3 || packing == 4 ? 2 : 1;
        int[] output = ProjectionMesh.outputSize(width, height, packing, projection);
        this.width = output[0];
        this.height = output[1];
        float eyeWidth = (float)width / columns * (packing == 2 ? 2 : 1);
        float eyeHeight = (float)height / rows * (packing == 4 ? 2 : 1);
        float diameter = Math.min(eyeWidth, eyeHeight);
        radiusX = diameter / (2 * eyeWidth * columns);
        radiusY = diameter / (2 * eyeHeight * rows);
        float eyePixelsX = (float)width / columns, eyePixelsY = (float)height / rows;
        if (projection == ProjectionMesh.CUBEMAP && (padding < 0 || eyePixelsX / 3 - 2f * padding < 1 || eyePixelsY / 2 - 2f * padding < 1))
            throw new IllegalArgumentException("The cubemap padding leaves no face pixels");
        if (projection == ProjectionMesh.EAC && (eyePixelsX < 7 || eyePixelsY < 10))
            throw new IllegalArgumentException("The image is too small for an equi-angular cubemap");
        try {
            int[] id = new int[1], found = new int[1];
            EGLConfig[] config = new EGLConfig[1];
            if (context == EGL_NO_CONTEXT || !eglQueryContext(display, context, EGL_CONFIG_ID, id, 0) ||
                !eglChooseConfig(display, new int[]{EGL_CONFIG_ID, id[0], EGL_NONE}, 0, config, 0, 1, found, 0) || found[0] != 1)
                throw new IllegalStateException("Cannot find the current headset EGL configuration");
            window = eglCreateWindowSurface(display, config[0], target, new int[]{EGL_NONE}, 0);
            if (window == EGL_NO_SURFACE) throw new IllegalStateException("Cannot open the panorama output surface");
            if (!eglQuerySurface(display, window, EGL_WIDTH, id, 0) || id[0] != this.width ||
                !eglQuerySurface(display, window, EGL_HEIGHT, id, 0) || id[0] != this.height)
                throw new IllegalStateException("The compositor surface dimensions differ from the packed panorama");
            ProjectionMesh mesh = new ProjectionMesh(projection, degrees, lensModel);
            program = glCreateProgram();
            attach(GL_VERTEX_SHADER, shaderText(assets, "panorama.vert"));
            attach(GL_FRAGMENT_SHADER, shaderText(assets, projection == ProjectionMesh.FISHEYE ? "fisheye.frag" : "cubemap.frag"));
            glLinkProgram(program);
            glGetProgramiv(program, GL_LINK_STATUS, found, 0);
            if (found[0] == 0) throw new IllegalStateException(glGetProgramInfoLog(program));
            position = glGetAttribLocation(program, "position");
            mapping = glGetAttribLocation(program, "mapping");
            transform = glGetUniformLocation(program, "transform");
            eyeRect = glGetUniformLocation(program, "eyeRect");
            scale = glGetUniformLocation(program, "scale");
            glUseProgram(program);
            glUniform2f(glGetUniformLocation(program, "eyePixels"), eyePixelsX, eyePixelsY);
            glUniform1f(glGetUniformLocation(program, "padding"), padding);
            glUniform1i(glGetUniformLocation(program, "equiAngular"), projection == ProjectionMesh.EAC ? 1 : 0);
            glUniform1i(glGetUniformLocation(program, "verticalStrip"), projection == ProjectionMesh.CUBEMAP_1X6 ? 1 : 0);
            glGenBuffers(2, buffers, 0);
            glBindBuffer(GL_ARRAY_BUFFER, buffers[0]);
            glBufferData(GL_ARRAY_BUFFER, mesh.vertices.length * 4, nativeBuffer(mesh.vertices.length * 4)
                .asFloatBuffer().put(mesh.vertices).position(0), GL_STATIC_DRAW);
            count = mesh.indices.length;
            glBindBuffer(GL_ELEMENT_ARRAY_BUFFER, buffers[1]);
            glBufferData(GL_ELEMENT_ARRAY_BUFFER, count * 2, nativeBuffer(count * 2).asShortBuffer().put(mesh.indices).position(0), GL_STATIC_DRAW);
            glGenTextures(1, texture, 0);
            int external = GLES11Ext.GL_TEXTURE_EXTERNAL_OES;
            glBindTexture(external, texture[0]);
            glTexParameteri(external, GL_TEXTURE_MIN_FILTER, GL_LINEAR);
            glTexParameteri(external, GL_TEXTURE_MAG_FILTER, GL_LINEAR);
            glTexParameteri(external, GL_TEXTURE_WRAP_S, GL_CLAMP_TO_EDGE);
            glTexParameteri(external, GL_TEXTURE_WRAP_T, GL_CLAMP_TO_EDGE);
            if (glGetError() != GL_NO_ERROR) throw new IllegalStateException("Cannot initialize the panorama texture or mesh");
            decoder = new SurfaceTexture(texture[0]);
            decoder.setDefaultBufferSize(width, height);
            // Count queued notifications (bounded to queue depth) so a final frame before pause is not coalesced away.
            decoder.setOnFrameAvailableListener(ignored -> pendingFrames.updateAndGet(n -> Math.min(n + 1, 8)), new Handler(Looper.getMainLooper()));
            input = new Surface(decoder);
        } catch (RuntimeException error) { close(); throw error; }
    }

    private static ByteBuffer nativeBuffer(int size) { return ByteBuffer.allocateDirect(size).order(ByteOrder.nativeOrder()); }

    private static String shaderText(AssetManager assets, String name) {
        StringBuilder text = new StringBuilder();
        try (BufferedReader source = new BufferedReader(new InputStreamReader(assets.open("quest/" + name), StandardCharsets.UTF_8))) {
            for (String line; (line = source.readLine()) != null;) text.append(line).append('\n');
        } catch (IOException error) { throw new IllegalStateException("Cannot read panorama shader " + name, error); }
        return text.toString();
    }

    private void attach(int type, String source) {
        int shader = glCreateShader(type);
        try {
            int[] result = new int[1];
            glShaderSource(shader, source);
            glCompileShader(shader);
            glGetShaderiv(shader, GL_COMPILE_STATUS, result, 0);
            if (result[0] == 0) throw new IllegalStateException(glGetShaderInfoLog(shader));
            glAttachShader(program, shader);
        } finally { glDeleteShader(shader); }
    }

    Surface input() { return input; }

    boolean present() {
        if (pendingFrames.get() <= 0) return presented;
        pendingFrames.decrementAndGet();
        if (!eglMakeCurrent(display, window, window, context)) throw new IllegalStateException("Cannot bind the panorama output");
        try {
            glActiveTexture(GL_TEXTURE0);
            glBindTexture(GLES11Ext.GL_TEXTURE_EXTERNAL_OES, texture[0]);
            decoder.updateTexImage();
            decoder.getTransformMatrix(matrix);
            glUseProgram(program);
            glUniformMatrix4fv(transform, 1, false, matrix, 0);
            glUniform2f(scale, radiusX * columns, radiusY * rows);
            glBindBuffer(GL_ARRAY_BUFFER, buffers[0]);
            glBindBuffer(GL_ELEMENT_ARRAY_BUFFER, buffers[1]);
            glEnableVertexAttribArray(position);
            glEnableVertexAttribArray(mapping);
            glVertexAttribPointer(position, 2, GL_FLOAT, false, 20, 0);
            glVertexAttribPointer(mapping, 3, GL_FLOAT, false, 20, 8);
            for (int y = 0; y < rows; y++) {
                for (int x = 0; x < columns; x++) {
                    glViewport(x * width / columns, y * height / rows, width / columns, height / rows);
                    glUniform4f(eyeRect, (float)x / columns, (float)y / rows, 1f / columns, 1f / rows);
                    glDrawElements(GL_TRIANGLE_STRIP, count, GL_UNSIGNED_SHORT, 0);
                }
            }
            glDisableVertexAttribArray(mapping);
            glDisableVertexAttribArray(position);
            if (glGetError() != GL_NO_ERROR || !eglSwapBuffers(display, window)) throw new IllegalStateException("Cannot present the panorama");
            presented = true;
            return true;
        } finally {
            if (!eglMakeCurrent(display, previousDraw, previousRead, context)) throw new IllegalStateException("Cannot restore the headset EGL surface");
        }
    }

    @Override public void close() {
        if (closed) return;
        closed = true;
        if (input != null) { input.release(); input = null; }
        if (decoder != null) { decoder.setOnFrameAvailableListener(null); decoder.release(); decoder = null; }
        if (context != EGL_NO_CONTEXT && display != EGL_NO_DISPLAY) {
            boolean hasContext = context.equals(eglGetCurrentContext())
                || eglMakeCurrent(display, previousDraw, previousRead, context);
            if (hasContext) {
                glDeleteBuffers(2, buffers, 0);
                glDeleteTextures(1, texture, 0);
                if (program != 0) { glUseProgram(0); glDeleteProgram(program); program = 0; }
            }
        }
        if (window != EGL_NO_SURFACE) { eglDestroySurface(display, window); window = EGL_NO_SURFACE; }
    }
}
