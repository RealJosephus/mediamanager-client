package dev.mediamanager.playback;

import com.sun.net.httpserver.HttpServer;
import java.io.ByteArrayInputStream;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.net.InetSocketAddress;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.Paths;
import java.util.Arrays;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.zip.Deflater;
import java.util.zip.DeflaterOutputStream;
import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

/** Exercise the APK installer with the verified publisher bytes and a local archive origin. */
final class QuestDepthInstallTest {
    private static void check(boolean valid, String message) {
        if (!valid) throw new AssertionError(message);
    }

    interface Attempt { void run() throws Exception; }
    private static void rejected(Attempt attempt) throws Exception {
        try { attempt.run(); } catch (IOException | JSONException expected) { return; }
        throw new AssertionError("Invalid depth request was accepted");
    }

    static ByteArrayInputStream json(Object value) {
        return new ByteArrayInputStream(value.toString().getBytes(StandardCharsets.UTF_8));
    }

    public static void main(String[] args) throws Exception {
        Path plugin = Paths.get("packages/plugins/zipdepth");
        JSONObject model = new JSONObject(new String(Files.readAllBytes(plugin.resolve("model.json")), StandardCharsets.UTF_8));
        Path published = Paths.get(args[0]).resolve(model.getString("id"));
        Path root = Files.createTempDirectory(Paths.get(args[1]), "headset-model").toRealPath();
        Path fixture = Paths.get(args[2]);
        Path apk = fixture.resolve("assets");
        DepthPluginAssets.Assets packaged = name -> Files.newInputStream(apk.resolve(name));
        JSONObject second = new JSONObject(new String(Files.readAllBytes(fixture.resolve("request.json")), StandardCharsets.UTF_8));
        DepthPluginAssets studio = DepthPluginAssets.resolve(packaged, second);
        check(studio.width == 256 && studio.height == 192 && studio.acceptsSource(640, 480, 4.0 / 3), "Unexpected fixture shape");
        String scope = "spatial-depth/studio-depth/";
        for (String[] role : new String[][]{{studio.preprocess, "compute/channels.glsl"}, {studio.scene, "passes/cut.frag"},
                {studio.normalize, "passes/range.frag"}, {studio.dibr, "passes/eyes.frag"}}) {
            check(role[0].equals(scope + role[1]), "Wrong native shader role: " + role[0]);
            check(Arrays.equals(DepthPluginAssets.read(packaged, role[0]), Files.readAllBytes(fixture.resolve("packages/studio-depth").resolve(role[1]))),
                "Shader bytes changed during staging");
        }
        DepthModelFiles other = DepthModelFiles.install(root.toFile(), packaged, studio, () -> false);
        check(other.graph.toPath().startsWith(root.resolve(scope + "default")), "Unscoped fixture model");
        check(other.input.equals("rgb") && other.output.equals("map"), "Fixture tensor names lost");
        for (java.io.File file : new java.io.File[]{other.graph, other.weights})
            check(Arrays.equals(Files.readAllBytes(file.toPath()),
                Files.readAllBytes(apk.resolve(scope + "models/files/" + file.getName().replace("picture.", "picture.ncnn.")))), "Bad packaged member");
        for (String[] change : new String[][]{{"pluginId", "../studio-depth"}, {"modelMetadataAsset", "../zipdepth/model.json"},
                {"preprocessShaderAsset", "rgb.comp"}, {"dibrShaderAsset", "passes/missing.frag"},
                {"normalizeShaderAsset", "compute/channels.glsl/../../passes/range.frag"}, {"inputLayout", "nhwc"},
                {"outputLayout", "nhwc-2x2-unshuffle"}}) {
            rejected(() -> DepthPluginAssets.resolve(packaged, new JSONObject(second.toString()).put(change[0], change[1])));
        }
        rejected(() -> DepthPluginAssets.resolve(packaged, new JSONObject(second.toString()).put("targetDelayFrames", 2)));
        rejected(() -> DepthPluginAssets.resolve(packaged, new JSONObject(second.toString()).put("targetDelayFrames", 1.5)));
        JSONArray catalog = new JSONArray(new String(Files.readAllBytes(apk.resolve("spatial-depth/catalog.json")), StandardCharsets.UTF_8));
        JSONObject studioManifest = catalog.getJSONObject(0);
        check(studioManifest.getString("id").equals("studio-depth"), "Catalog order changed");
        DepthPluginAssets.Assets changedManifest = name -> name.equals("spatial-depth/catalog.json") ? json(catalog) : packaged.open(name);
        studioManifest.getJSONArray("assets").put("../zipdepth/dibr.frag");
        rejected(() -> DepthPluginAssets.resolve(changedManifest, new JSONObject(second.toString()).put("dibrShaderAsset", "../zipdepth/dibr.frag")));
        studioManifest.put("requiredHostCapabilities", new JSONArray().put("tfliteGpu"));
        rejected(() -> DepthPluginAssets.resolve(changedManifest, second));
        JSONObject altered = new JSONObject(new String(DepthPluginAssets.read(packaged, studio.metadata), StandardCharsets.UTF_8));
        DepthPluginAssets.Assets changedModel = name -> name.equals(studio.metadata) ? json(altered) : packaged.open(name);
        JSONObject member = altered.getJSONObject("ncnn").getJSONObject("graph");
        member.put("file", "../outside");
        rejected(() -> DepthModelFiles.install(root.toFile(), changedModel, studio, () -> false));
        member.put("file", "picture.param").put("asset", "../zipdepth/model.json");
        rejected(() -> DepthModelFiles.install(root.toFile(), changedModel, studio, () -> false));
        member.put("asset", "models/files/picture.ncnn.param").put("sha256", String.format("%064d", 0));
        rejected(() -> DepthModelFiles.install(root.toFile(), changedModel, studio, () -> false));
        altered.getJSONObject("input").put("height", 288);
        rejected(() -> DepthModelFiles.install(root.toFile(), changedModel, studio, () -> false));

        JSONObject ncnn = model.getJSONObject("ncnn");
        ByteArrayOutputStream archive = new ByteArrayOutputStream();
        for (String part : new String[]{"graph", "weights"}) {
            JSONObject item = ncnn.getJSONObject(part);
            archive.write(new byte[64]);
            item.put("offset", archive.size());
            Deflater compressor = new Deflater(1, true);
            try (DeflaterOutputStream out = new DeflaterOutputStream(archive, compressor)) {
                Files.copy(published.resolve(item.getString("file")), out);
            } finally { compressor.end(); }
            item.put("deflateBytes", archive.size() - item.getInt("offset"));
        }
        byte[] zip = archive.toByteArray();
        ncnn.put("archiveBytes", zip.length);
        HttpServer server = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        AtomicInteger requests = new AtomicInteger();
        AtomicBoolean corrupt = new AtomicBoolean();
        server.createContext("/model", exchange -> {
            try {
                int count = requests.incrementAndGet();
                if (count == 2) { // A CDN can ignore Range and send the whole archive.
                    exchange.sendResponseHeaders(200, zip.length);
                    exchange.getResponseBody().write(zip);
                } else {
                    String range = exchange.getRequestHeaders().getFirst("Range");
                    String[] offsets = range.substring("bytes=".length()).split("-");
                    int start = Integer.parseInt(offsets[0]), end = Integer.parseInt(offsets[1]);
                    exchange.getResponseHeaders().set("Content-Range", "bytes " + start + "-" + end + "/" + zip.length);
                    exchange.sendResponseHeaders(206, end + 1 - start);
                    if (corrupt.get()) exchange.getResponseBody().write(new byte[end + 1 - start]);
                    else exchange.getResponseBody().write(zip, start, end + 1 - start);
                }
            } finally { exchange.close(); }
        });
        server.start();
        try {
            ncnn.put("archiveUrl", "http://127.0.0.1:" + server.getAddress().getPort() + "/model");
            DepthPluginAssets.Assets assets = name -> name.equals("spatial-depth/zipdepth/model.json") ? json(model) : packaged.open(name);
            JSONObject first = new JSONObject(second.toString()).put("pluginId", "zipdepth")
                .put("modelMetadataAsset", "model.json").put("preprocessShaderAsset", "rgb.comp")
                .put("sceneShaderAsset", "scene.frag").put("normalizeShaderAsset", "normalize.frag").put("dibrShaderAsset", "dibr.frag")
                .put("inputWidth", 512).put("inputHeight", 288);
            DepthPluginAssets selected = DepthPluginAssets.resolve(assets, first);
            check(!selected.acceptsSource(640, 480, 4.0 / 3) && selected.acceptsSource(1920, 1080, 16.0 / 9), "Missing package aspect filter");
            DepthModelFiles installed = DepthModelFiles.install(root.toFile(), assets, selected, () -> false);
            check(installed.graph.toPath().startsWith(root.resolve("spatial-depth/zipdepth/default")), "Unscoped publisher files");
            check(requests.get() == 2, "Expected one request per published member");
            for (java.io.File file : new java.io.File[]{installed.graph, installed.weights})
                check(Arrays.equals(Files.readAllBytes(file.toPath()), Files.readAllBytes(published.resolve(file.getName()))),
                      "Installed bytes differ from the publisher");
            check(Arrays.equals(Files.readAllBytes(installed.graph.toPath().resolveSibling("LICENSE")), Files.readAllBytes(plugin.resolve("LICENSE"))),
                  "Missing publisher license");
            DepthModelFiles.install(root.toFile(), assets, selected, () -> false);
            check(requests.get() == 2, "Valid cache triggered a network request");
            byte[] previous = {1, 2, 3};
            Files.write(installed.weights.toPath(), previous);
            corrupt.set(true);
            try {
                DepthModelFiles.install(root.toFile(), assets, selected, () -> false);
                throw new AssertionError("Corrupt model accepted");
            } catch (IOException expected) {
                check(Arrays.equals(Files.readAllBytes(installed.weights.toPath()), previous), "Partial file replaced the old model");
                check(installed.weights.getParentFile().list().length == 3, "Temporary downloads were retained");
            }
            try {
                DepthModelFiles.install(root.toFile(), assets, selected, () -> true);
                throw new AssertionError("Cancelled install succeeded");
            } catch (IOException expected) { check(requests.get() == 3, "Cancelled install opened the network"); }
            ncnn.getJSONObject("graph").put("offset", zip.length);
            rejected(() -> DepthModelFiles.install(root.toFile(), assets, selected, () -> false));
            check(requests.get() == 3, "Invalid archive slice opened the network");
        } finally { server.stop(0); }
    }
}
