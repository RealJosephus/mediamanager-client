package dev.mediamanager.playback;

import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.StandardCopyOption;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.util.function.BooleanSupplier;
import java.util.zip.DataFormatException;
import java.util.zip.Inflater;
import org.json.JSONException;
import org.json.JSONObject;

/** Install pinned ncnn members from the package or publisher's archive on explicit request. */
final class DepthModelFiles {
    final DepthPluginAssets plugin;
    final File graph, weights;
    final String input, output;

    private DepthModelFiles(DepthPluginAssets plugin, File graph, File weights, JSONObject ncnn) throws JSONException {
        this.plugin = plugin;
        this.graph = graph;
        this.weights = weights;
        input = ncnn.getString("inputName");
        output = ncnn.getString("outputName");
    }

    static DepthModelFiles install(File root, DepthPluginAssets.Assets assets, DepthPluginAssets plugin, BooleanSupplier cancelled)
            throws IOException, JSONException {
        return install(root, assets, plugin, url -> (HttpURLConnection)url.openConnection(), cancelled);
    }

    interface ConnectionFactory {
        HttpURLConnection open(URL url) throws IOException;
    }

    static DepthModelFiles install(File root, DepthPluginAssets.Assets assets, DepthPluginAssets plugin,
                                   ConnectionFactory network, BooleanSupplier cancelled) throws IOException, JSONException {
        check(cancelled);
        byte[] metadata = DepthPluginAssets.read(assets, plugin.metadata);
        JSONObject model = new JSONObject(new String(metadata, StandardCharsets.UTF_8));
        JSONObject tensor = model.getJSONObject("input"), result = model.getJSONObject("output");
        // The shader supplies three scalar planes, including the model's channel order and numeric range.
        String color = tensor.getString("color");
        if (DepthPluginAssets.integer(tensor, "width", 1, Integer.MAX_VALUE) != plugin.width ||
            DepthPluginAssets.integer(tensor, "height", 1, Integer.MAX_VALUE) != plugin.height ||
            !("RGB".equals(color) || "BGR".equals(color)) || !"float32".equals(tensor.getString("dtype")) ||
            !"relative-inverse-depth".equals(result.getString("quantity")) || !"larger".equals(result.getString("nearer")) ||
            !Boolean.FALSE.equals(result.get("temporalState"))) throw new IOException("Unsupported depth model tensors");
        JSONObject ncnn = model.getJSONObject("ncnn");
        // Content addressing keeps a new descriptor from replacing files used by a live session.
        File directory = bounded(root.getCanonicalFile(), "spatial-depth/" + plugin.id + "/default/" + hex(sha256().digest(metadata)));
        JSONObject graph = ncnn.getJSONObject("graph"), weights = ncnn.getJSONObject("weights");
        File graphFile = memberFile(directory, graph), weightsFile = memberFile(directory, weights);
        if (graphFile.equals(weightsFile)) throw new IOException("Duplicate depth model filenames");
        Files.createDirectories(directory.toPath());
        byte[] license = DepthPluginAssets.read(assets, plugin.owned(model.getString("licenseAsset")));
        if (!hex(sha256().digest(license)).equals(model.getString("licenseSha256"))) throw new IOException("Invalid depth model license");
        File notice = bounded(directory, "LICENSE");
        if (!matches(notice, license.length, model.getString("licenseSha256"), cancelled)) {
            File temp = File.createTempFile("license-", ".part", directory);
            try {
                Files.write(temp.toPath(), license);
                publish(temp, notice);
            } finally { Files.deleteIfExists(temp.toPath()); }
        }
        member(graphFile, assets, plugin, ncnn, graph, network, cancelled);
        member(weightsFile, assets, plugin, ncnn, weights, network, cancelled);
        check(cancelled);
        return new DepthModelFiles(plugin, graphFile, weightsFile, ncnn);
    }

    private static File bounded(File directory, String name) throws IOException {
        File file = new File(directory, name);
        if (!file.getCanonicalFile().equals(file) || !file.toPath().startsWith(directory.toPath()))
            throw new IOException("Invalid model storage path");
        return file;
    }

    private static File memberFile(File directory, JSONObject member) throws IOException, JSONException {
        String name = member.getString("file");
        if (!DepthPluginAssets.safeName(name) || name.equalsIgnoreCase("LICENSE"))
            throw new IOException("Invalid model filename");
        return bounded(directory, name);
    }

    private static void member(File target, DepthPluginAssets.Assets assets, DepthPluginAssets plugin, JSONObject ncnn,
                               JSONObject member, ConnectionFactory network, BooleanSupplier cancelled)
            throws IOException, JSONException {
        long bytes = DepthPluginAssets.integer(member, "bytes", 1, Integer.MAX_VALUE);
        String hash = member.getString("sha256");
        if (!hash.matches("[0-9a-f]{64}")) throw new IOException("Invalid depth member digest");
        if (member.has("asset")) {
            String path = plugin.owned(member.getString("asset"));
            if (!matches(target, bytes, hash, cancelled)) copyAsset(assets, path, target, bytes, hash, cancelled);
            return;
        }
        URL url = new URL(ncnn.getString("archiveUrl"));
        if (!url.getProtocol().equals("https") && !url.getProtocol().equals("http")) throw new IOException("Invalid model archive URL");
        long archiveBytes = DepthPluginAssets.integer(ncnn, "archiveBytes", 1, (1L << 53) - 1);
        int packed = (int)DepthPluginAssets.integer(member, "deflateBytes", 1, Integer.MAX_VALUE);
        long start = DepthPluginAssets.integer(member, "offset", 0, archiveBytes - packed);
        if (matches(target, bytes, hash, cancelled)) return;
        check(cancelled);
        HttpURLConnection connection = network.open(url);
        connection.setConnectTimeout(15000);
        connection.setReadTimeout(20000);
        long end = start + packed - 1;
        connection.setRequestProperty("Range", "bytes=" + start + "-" + end);
        connection.setRequestProperty("Accept-Encoding", "identity");
        File temp = File.createTempFile("model-", ".part", target.getParentFile());
        try {
            int status = connection.getResponseCode();
            if (status != 200 && !(status == 206 && ("bytes " + start + "-" + end + "/" + archiveBytes)
                    .equals(connection.getHeaderField("Content-Range"))))
                throw new IOException("Unexpected model archive response (HTTP " + status + ")");
            try (InputStream source = connection.getInputStream(); FileOutputStream dest = new FileOutputStream(temp)) {
                if (status == 200) {
                    for (long left = start; left > 0;) {
                        check(cancelled);
                        long count = source.skip(Math.min(left, 65536));
                        if (count == 0) {
                            if (source.read() < 0) throw new IOException("Truncated model archive");
                            count = 1;
                        }
                        left -= count;
                    }
                }
                inflate(source, dest, packed, bytes, hash, cancelled);
            }
            publish(temp, target);
        } finally {
            connection.disconnect();
            Files.deleteIfExists(temp.toPath());
        }
    }

    private static void copyAsset(DepthPluginAssets.Assets assets, String path, File target, long bytes, String hash,
                                  BooleanSupplier cancelled) throws IOException {
        File temp = File.createTempFile("model-", ".part", target.getParentFile());
        try {
            MessageDigest digest = sha256();
            long written = 0;
            try (InputStream in = assets.open(path); FileOutputStream out = new FileOutputStream(temp)) {
                byte[] buf = new byte[32768];
                for (int n; (n = in.read(buf)) != -1;) {
                    check(cancelled);
                    written += n;
                    if (written > bytes) throw new IOException("Packaged model exceeds the declared size");
                    digest.update(buf, 0, n);
                    out.write(buf, 0, n);
                }
            }
            if (written != bytes || !hex(digest.digest()).equals(hash)) throw new IOException("Packaged depth model failed integrity verification");
            publish(temp, target);
        } finally { Files.deleteIfExists(temp.toPath()); }
    }

    private static void inflate(InputStream source, FileOutputStream dest, int packed, long bytes, String hash,
                                BooleanSupplier cancelled) throws IOException {
        Inflater inflater = new Inflater(true);
        MessageDigest digest = sha256();
        byte[] compressed = new byte[32768], plain = new byte[32768];
        long written = 0;
        boolean padded = false;
        try {
            while (!inflater.finished()) {
                check(cancelled);
                if (inflater.needsInput()) {
                    if (packed == 0) {
                        if (padded) throw new IOException("Truncated compressed model");
                        inflater.setInput(new byte[1]); // zlib may need one lookahead byte for raw DEFLATE.
                        padded = true;
                    } else {
                        int count = source.read(compressed, 0, Math.min(packed, compressed.length));
                        if (count <= 0) throw new IOException("Truncated model archive");
                        inflater.setInput(compressed, 0, count);
                        packed -= count;
                    }
                }
                int count = inflater.inflate(plain);
                if (count == 0 && !inflater.finished() && !inflater.needsInput()) throw new IOException("Invalid compressed model");
                written += count;
                if (written > bytes) throw new IOException("Model exceeds the declared size");
                dest.write(plain, 0, count);
                digest.update(plain, 0, count);
            }
            if (packed != 0 || (!padded && inflater.getRemaining() != 0) || written != bytes || !hex(digest.digest()).equals(hash))
                throw new IOException("Depth model failed integrity verification");
        } catch (DataFormatException e) { throw new IOException("Invalid compressed model", e); }
        finally { inflater.end(); }
    }

    private static boolean matches(File file, long size, String expected, BooleanSupplier cancelled) throws IOException {
        if (!file.isFile() || file.length() != size) return false;
        MessageDigest digest = sha256();
        try (InputStream in = new FileInputStream(file)) {
            byte[] buf = new byte[32768];
            for (int n; (n = in.read(buf)) != -1;) { check(cancelled); digest.update(buf, 0, n); }
        }
        return hex(digest.digest()).equals(expected);
    }

    private static void publish(File temp, File dest) throws IOException {
        Files.move(temp.toPath(), dest.toPath(), StandardCopyOption.ATOMIC_MOVE, StandardCopyOption.REPLACE_EXISTING);
    }
    private static void check(BooleanSupplier cancelled) throws IOException {
        if (cancelled.getAsBoolean()) throw new IOException("Depth model preparation cancelled");
    }
    private static MessageDigest sha256() {
        try { return MessageDigest.getInstance("SHA-256"); }
        catch (NoSuchAlgorithmException impossible) { throw new AssertionError(impossible); }
    }
    private static String hex(byte[] bytes) {
        StringBuilder text = new StringBuilder(2 * bytes.length);
        for (byte b : bytes) text.append(Character.forDigit((b & 255) >> 4, 16)).append(Character.forDigit(b & 15, 16));
        return text.toString();
    }
}
