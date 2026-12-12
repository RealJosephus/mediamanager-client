package dev.mediamanager.playback;

/** Positions cover one equirectangular eye. Attributes carry either circular lens coordinates or viewing directions. */
final class ProjectionMesh {
    static final int FISHEYE = 4, CUBEMAP = 5, EAC = 6, CUBEMAP_1X6 = 7;
    final float[] vertices;
    final short[] indices;

    static int[] outputSize(int width, int height, int packing, int projection) {
        int columns = packing == 1 || packing == 2 ? 2 : 1;
        int rows = packing == 3 || packing == 4 ? 2 : 1;
        if (width <= 0 || height <= 0 || width % columns != 0 || height % rows != 0 || packing < 0 || packing > 4)
            throw new IllegalArgumentException("Invalid packed panorama dimensions");
        if (projection != CUBEMAP_1X6) return new int[]{width, height};
        int eyeHeight = height / rows;
        if (eyeHeight < 6) throw new IllegalArgumentException("Each cubemap face needs at least one pixel row");
        // The decoder keeps the vertical atlas. Each projected eye spans four face widths and two face heights.
        return new int[]{Math.multiplyExact(width, 4), rows * (int)((eyeHeight + 1L) / 3)};
    }

    ProjectionMesh(int projection, float degrees) {
        this(projection, degrees, null);
    }

    // Radial fits in radians from Paul Bourke's fisheye measurements
    // https://paulbourke.net/dome/fisheyecorrect/ (also tabulated in hemispheR).
    // The RF 5.2 mm fit is linear. Its constant factor cancels on normalization.
    private static double distance(String model, double angle) {
        switch (model) {
            case "mkx200": return angle * (0.5898 + angle * (-0.0133 + angle * (0.0193 - angle * 0.0099)));
            case "mkx22": return angle * (0.6622 + angle * (-0.0163 + angle * (0.0029 - angle * 0.0169)));
            case "vrca220": return angle * (0.6984 + angle * (0.0173 + angle * (-0.0421 - angle * 0.0080)));
            case "equidistant":
            case "rf52": return angle;
            default: throw new IllegalArgumentException("Unknown fisheye lens model");
        }
    }

    ProjectionMesh(int projection, float degrees, String lensModel) {
        boolean circular = projection == FISHEYE;
        if (!circular && projection != CUBEMAP && projection != EAC && projection != CUBEMAP_1X6)
            throw new IllegalArgumentException("Unknown projection mesh");
        if (circular && !(degrees >= 180 && degrees <= 220)) throw new IllegalArgumentException("Invalid circular lens field of view");
        boolean hemisphere = circular && degrees == 180;
        double span = hemisphere ? Math.PI : 2 * Math.PI;
        double halfLens = Math.toRadians(degrees / 2);
        String model = lensModel != null ? lensModel : "equidistant";
        if (circular && ((model.equals("rf52") && degrees > 190) || (model.equals("mkx200") && degrees > 200)))
            throw new IllegalArgumentException("The selected angle exceeds the lens field");
        double rim = circular ? distance(model, halfLens) : 1;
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
                    double angle = Math.atan2(length, dz);
                    // Normalize cropped lenses at the visible rim. Never extrapolate
                    // the measured polynomial into the masked rear hemisphere.
                    double radius = angle <= halfLens ? distance(model, angle) / rim : angle / halfLens;
                    vertices[vertex++] = length < 1e-8 ? 0 : (float)(dx * radius / length);
                    vertices[vertex++] = length < 1e-8 ? 0 : (float)(dy * radius / length);
                    vertices[vertex++] = (float)(angle / halfLens);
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
