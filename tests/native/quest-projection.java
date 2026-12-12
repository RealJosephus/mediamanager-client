package dev.mediamanager.playback;

final class QuestProjectionTest {
    private static void near(double actual, double expected) {
        if (Math.abs(actual - expected) > 0.00001) throw new AssertionError(actual + " differs from " + expected);
    }

    public static void main(String[] args) {
        int center = (45 * 181 + 90) * 5;
        String[] models = {"mkx200", "mkx22", "vrca220", "rf52"};
        int[] fields = {200, 220, 220, 190};
        double[] radiiAt60 = {0.61353898, 0.65715524, 0.69375629, 0.63157895};
        for (int i = 0; i < models.length; ++i) {
            float[] lens = new ProjectionMesh(ProjectionMesh.FISHEYE, fields[i], models[i]).vertices;
            near(lens[center + 30 * 5 + 2], radiiAt60[i]);
            near(lens[center - 30 * 181 * 5 + 3], -radiiAt60[i]);
            near(lens[center + 30 * 5 + 4], 120.0 / fields[i]);
            double previous = 0;
            for (int step = 1; step <= 90; ++step) {
                int at = center + step * 5;
                if (step * 4 > fields[i]) {
                    if (lens[at + 4] <= 1) throw new AssertionError("Rear ray projected into lens");
                } else {
                    if (lens[at + 2] <= previous || lens[at + 2] > 1) throw new AssertionError("Folded lens");
                    previous = lens[at + 2];
                }
            }
            float[] cropped = new ProjectionMesh(ProjectionMesh.FISHEYE, 180, models[i]).vertices;
            near(cropped[(45 * 91 + 90) * 5 + 2], 1);
        }
        for (int field : new int[]{180, 190, 200, 205, 220}) {
            ProjectionMesh mesh = new ProjectionMesh(ProjectionMesh.FISHEYE, field);
            int columns = field == 180 ? 90 : 180;
            int stride = columns + 1;
            for (short index : mesh.indices)
                if (Short.toUnsignedInt(index) >= mesh.vertices.length / 5) throw new AssertionError("Invalid vertex");
            int triangles = 0;
            for (int i = 2; i < mesh.indices.length; i++) {
                int a = mesh.indices[i - 2], b = mesh.indices[i - 1], c = mesh.indices[i];
                if (a == b || a == c || b == c) continue;
                if (Math.max(a, Math.max(b, c)) - Math.min(a, Math.min(b, c)) > stride + 1)
                    throw new AssertionError("Strip crosses outside its cell");
                triangles++;
            }
            if (triangles != 2 * columns * 90) throw new AssertionError("Incomplete mesh");
            int origin = (45 * stride + columns / 2) * 5;
            float[] vertices = mesh.vertices;
            for (int i = 0; i < 5; i++) near(vertices[origin + i], 0);
            // Both grids advance two degrees per cell. A horizontal or vertical ray maps linearly in angle.
            near(vertices[origin + 30 * 5 + 2], 120.0 / field);
            near(vertices[origin + 30 * stride * 5 + 3], 120.0 / field);
            near(vertices[origin - 30 * 5 + 2], -120.0 / field);
            near(vertices[origin - 30 * stride * 5 + 3], -120.0 / field);
            int diagonal = origin + (15 * stride + 30) * 5;
            double radius = Math.acos(Math.cos(Math.PI / 6) * Math.cos(Math.PI / 3)) / Math.toRadians(field / 2.0);
            near(vertices[diagonal + 4], radius);
            near(Math.hypot(vertices[diagonal + 2], vertices[diagonal + 3]), radius);
            if (field > 180 && vertices[(45 * stride) * 5 + 4] <= 1) throw new AssertionError("Unmasked rear hemisphere");
        }
        for (int kind : new int[]{ProjectionMesh.CUBEMAP, ProjectionMesh.EAC, ProjectionMesh.CUBEMAP_1X6}) {
            ProjectionMesh cube = new ProjectionMesh(kind, 180);
            near(cube.vertices[center + 4], 1);
            near(cube.vertices[center - 45 * 5 + 2], -1);
            near(cube.vertices[center + 45 * 5 + 2], 1);
            near(cube.vertices[center + 45 * 181 * 5 + 3], 1);
            near(cube.vertices[center - 45 * 181 * 5 + 3], -1);
            near(cube.vertices[center - 90 * 5 + 4], -1);
        }
        try { new ProjectionMesh(ProjectionMesh.FISHEYE, Float.NaN); throw new AssertionError("Accepted invalid lens angle"); }
        catch (IllegalArgumentException expected) { }
        for (int[] strip : new int[][]{{128, 768, 0, 512, 256}, {256, 768, 1, 1024, 256},
                                       {128, 768, 2, 512, 256}, {128, 1536, 3, 512, 512}, {128, 768, 4, 512, 256},
                                       {256, 766, 1, 1024, 255}, {128, 1526, 3, 512, 508}}) {
            int[] output = ProjectionMesh.outputSize(strip[0], strip[1], strip[2], ProjectionMesh.CUBEMAP_1X6);
            near(output[0], strip[3]);
            near(output[1], strip[4]);
        }
        try { ProjectionMesh.outputSize(128, 10, 3, ProjectionMesh.CUBEMAP_1X6); throw new AssertionError("Accepted an empty face"); }
        catch (IllegalArgumentException expected) { }
        System.out.println("Verified circular lens meshes, cubemap viewing directions and vertical atlas output sizes");
    }
}
