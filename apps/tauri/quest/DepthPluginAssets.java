package dev.mediamanager.playback;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.nio.charset.StandardCharsets;
import java.util.HashSet;
import java.util.Set;
import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

/** Resolve worker-selected roles against the APK's own inventory before opening any model files. */
final class DepthPluginAssets {
    interface Assets { InputStream open(String path) throws IOException; }
    final String id, metadata, preprocess, scene, normalize, dibr;
    final int width, height;
    private final Set<String> declared = new HashSet<>();
    private final int aspectWidth, aspectHeight;

    static DepthPluginAssets resolve(Assets assets, JSONObject descriptor) throws IOException, JSONException {
        String id = descriptor.getString("pluginId");
        JSONArray catalog = new JSONArray(new String(read(assets, "spatial-depth/catalog.json"), StandardCharsets.UTF_8));
        for (int i = 0; i < catalog.length(); i++) {
            JSONObject manifest = catalog.getJSONObject(i);
            if (id.equals(manifest.getString("id"))) return new DepthPluginAssets(assets, manifest, descriptor);
        }
        throw new IOException("Depth plugin is not installed");
    }

    private DepthPluginAssets(Assets assets, JSONObject manifest, JSONObject d) throws JSONException, IOException {
        id = manifest.getString("id");
        if (!id.matches("[a-z0-9][a-z0-9-]{1,62}[a-z0-9]") || !"spatial-depth".equals(manifest.getString("slot")))
            throw new IOException("Invalid depth plugin manifest");
        JSONArray caps = manifest.has("requiredHostCapabilities") ? manifest.getJSONArray("requiredHostCapabilities") : null;
        for (int i = 0; caps != null && i < caps.length(); i++)
            if (!"vulkanFp16".equals(caps.getString(i))) throw new IOException("Unsupported depth plugin capability");
        JSONArray ratio = manifest.has("sourceAspectRatio") ? manifest.getJSONArray("sourceAspectRatio") : null;
        aspectWidth = ratio == null ? 0 : ratio.getInt(0);
        aspectHeight = ratio == null ? 0 : ratio.getInt(1);
        if (ratio != null && (ratio.length() != 2 || aspectWidth <= 0 || aspectHeight <= 0))
            throw new IOException("Invalid depth model source aspect ratio");
        JSONArray files = manifest.getJSONArray("assets");
        for (int i = 0; i < files.length(); i++) declared.add(files.getString(i));
        width = (int)integer(d, "inputWidth", 1, Integer.MAX_VALUE);
        height = (int)integer(d, "inputHeight", 1, Integer.MAX_VALUE);
        integer(d, "targetDelayFrames", 1, 1);
        // Two FP16 values per shared RGBA8 texel. ncnn's FP32 RGB planes must have no channel padding.
        long pixels = (long)width * height;
        if ((width & 1) != 0 || pixels % 4 != 0 || pixels > Integer.MAX_VALUE / 3 ||
                !"nchw".equals(d.optString("inputLayout", "nchw")) || !"nchw-direct".equals(d.getString("outputLayout"))
                || !Boolean.TRUE.equals(d.get("relativeInverseDepth")) || !Boolean.TRUE.equals(d.get("sceneCutReset")))
            throw new IOException("Unsupported depth tensor layout");
        metadata = role(d, "modelMetadataAsset", "json");
        preprocess = role(d, "preprocessShaderAsset", "comp|glsl");
        scene = role(d, "sceneShaderAsset", "frag|glsl");
        normalize = role(d, "normalizeShaderAsset", "frag|glsl");
        dibr = role(d, "dibrShaderAsset", "frag|glsl");
        for (String path : new String[]{preprocess, scene, normalize, dibr})
            if (read(assets, path).length == 0) throw new IOException("Empty depth shader: " + path);
    }

    boolean acceptsSource(int w, int h, double displayAspect) {
        return aspectWidth == 0 || ((long)w * aspectHeight == (long)h * aspectWidth
            && Math.abs(displayAspect - (double)aspectWidth / aspectHeight) < 0.01);
    }

    String owned(String name) throws IOException {
        if (!declared.contains(name)) throw new IOException("Undeclared depth asset: " + name);
        for (String part : name.split("/", -1)) if (!safeName(part)) throw new IOException("Invalid depth asset path");
        return "spatial-depth/" + id + "/" + name;
    }

    private String role(JSONObject descriptor, String key, String extensions) throws IOException, JSONException {
        String name = descriptor.getString(key);
        if (!name.matches("(?i).+\\.(?:" + extensions + ")")) throw new IOException("Invalid shader or metadata type for " + key);
        return owned(name);
    }

    static boolean safeName(String name) {
        return !name.isEmpty() && name.equals(name.trim()) && !name.equals(".") && !name.equals("..")
            && !name.matches("(?s).*[\\p{Cntrl}/\\\\:?#].*");
    }

    static long integer(JSONObject object, String key, long min, long max) throws JSONException, IOException {
        Object value = object.get(key);
        if (value instanceof Number) {
            Number n = (Number)value;
            long result = n.longValue();
            if (n.doubleValue() == result && result >= min && result <= max) return result;
        }
        throw new IOException("Invalid depth declaration: " + key);
    }

    static byte[] read(Assets assets, String path) throws IOException {
        try (InputStream in = assets.open(path); ByteArrayOutputStream out = new ByteArrayOutputStream()) {
            byte[] buf = new byte[4096];
            for (int n; (n = in.read(buf)) != -1;) {
                if (out.size() + n > 1024 * 1024) throw new IOException("Depth text asset exceeds 1 MiB");
                out.write(buf, 0, n);
            }
            return out.toByteArray();
        }
    }
}
