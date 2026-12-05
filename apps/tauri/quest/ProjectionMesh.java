package dev.mediamanager.playback;

/** Positions cover one equirectangular eye. Attributes carry either circular lens coordinates or viewing directions. */
final class ProjectionMesh {
    static final int FISHEYE = 4, CUBEMAP = 5, EAC = 6;
    final float[] vertices;
    final short[] indices;

    ProjectionMesh(int projection, float degrees) {
        boolean circular = projection == FISHEYE;
        if (!circular && projection != CUBEMAP && projection != EAC) throw new IllegalArgumentException("Unknown projection mesh");
        if (circular && !(degrees >= 180 && degrees <= 220)) throw new IllegalArgumentException("Invalid circular lens field of view");
        boolean hemisphere = circular && degrees == 180;
        double span = hemisphere ? Math.PI : 2 * Math.PI;
        double halfLens = Math.toRadians(degrees / 2);
        int columns = hemisphere ? 90 : 180, rows = 90, stride = columns + 1;
        vertices = new float[stride * (rows + 1) * 5];
        int vertex = 0;
        for (int row = 0; row <= rows; row++) {
            double y = 2.0 * row / rows - 1, latitude = y * Math.PI / 2;
            for (int col = 0; col <= columns; col++) {
                double x = 2.0 * col / columns - 1, longitude = x * span / 2;
                double dx = Math.sin(longitude) * Math.cos(latitude), dy = Math.sin(latitude);
                double dz = Math.cos(longitude) * Math.cos(latitude);
                vertices[vertex++] = (float)x;
                vertices[vertex++] = (float)y;
                if (circular) {
                    double length = Math.hypot(dx, dy);
                    double radius = Math.atan2(length, dz) / halfLens;
                    vertices[vertex++] = length < 1e-8 ? 0 : (float)(dx * radius / length);
                    vertices[vertex++] = length < 1e-8 ? 0 : (float)(dy * radius / length);
                    vertices[vertex++] = (float)radius;
                } else {
                    vertices[vertex++] = (float)dx;
                    vertices[vertex++] = (float)dy;
                    vertices[vertex++] = (float)dz;
                }
            }
        }
        indices = new short[rows * 2 * stride + (rows - 1) * 2];
        int index = 0;
        for (int row = 0; row < rows; row++) {
            if (row > 0) indices[index++] = (short)(row * stride);
            for (int col = 0; col <= columns; col++) {
                indices[index++] = (short)(row * stride + col);
                indices[index++] = (short)((row + 1) * stride + col);
            }
            if (row + 1 < rows) indices[index++] = (short)((row + 2) * stride - 1);
        }
    }
}
