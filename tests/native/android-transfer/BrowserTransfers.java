package dev.mediamanager.transfertest;

import android.app.Activity;
import android.app.Instrumentation;
import android.content.Context;
import android.os.Bundle;
import android.webkit.CookieManager;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import dev.mediamanager.playback.WebTransfers;
import java.io.File;
import java.io.FileInputStream;
import java.io.BufferedInputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.util.UUID;
import java.util.concurrent.Callable;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.FutureTask;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicReference;
import org.json.JSONArray;
import org.json.JSONObject;
import org.json.JSONTokener;

/** Runs in the debug APK's process. No production activity or bridge exposes these controls. */
public final class BrowserTransfers extends Instrumentation {
    private static final String BASE = "http://127.0.0.1:17823/";
    private WebTransfers store;
    private WebView page;
    private CookieManager cookies;

    private static void require(boolean value, String message) {
        if (!value) throw new AssertionError(message);
    }

    private <T> T ui(Callable<T> read) throws Exception {
        FutureTask<T> call = new FutureTask<>(read);
        runOnMainSync(call);
        return call.get(10, TimeUnit.SECONDS);
    }

    @Override public void onCreate(Bundle args) {
        super.onCreate(args);
        start();
    }

    @Override public void onStart() {
        Bundle report = new Bundle();
        int result = Activity.RESULT_CANCELED;
        try {
            exercise();
            report.putString("result", "transfers-verified");
            result = Activity.RESULT_OK;
        } catch (Throwable error) {
            report.putString("failure", android.util.Log.getStackTraceString(error));
        } finally {
            runOnMainSync(() -> {
                if (store != null) store.shutdown();
                if (page != null) page.destroy();
            });
            finish(result, report);
        }
    }

    private String startTransfer(String address, long size) throws Exception {
        return ui(() -> {
            JSONArray before = store.items();
            store.start(page, cookies, address, "Fixture", "attachment; filename=\"signed.bin\"",
                    "application/octet-stream", size);
            JSONArray after = store.items();
            require(after.length() == before.length() + 1, "Missing native transfer");
            JSONObject item = after.getJSONObject(before.length());
            require(!item.toString().contains("private"), "Signed request leaked");
            return item.getString("id");
        });
    }

    private void waitFor(String id, String expected) throws Exception {
        for (int attempt = 0; attempt < 300; attempt++) {
            JSONObject item = ui(() -> {
                JSONArray list = store.items();
                for (int i = 0; i < list.length(); i++) {
                    if (list.getJSONObject(i).getString("id").equals(id)) return list.getJSONObject(i);
                }
                throw new AssertionError("Lost transfer record");
            });
            String status = item.getString("status");
            if (expected.equals(status)) {
                if (!status.equals("downloading") || item.getLong("receivedBytes") > 0) return;
            }
            require(status.equals("downloading"), "Unexpected transfer outcome " + status + " for " + expected);
            Thread.sleep(50);
        }
        throw new AssertionError("Transfer never reached " + expected);
    }

    private static void verify(File file) throws Exception {
        require(file.length() == 131089, "Wrong payload length");
        try (BufferedInputStream stream = new BufferedInputStream(new FileInputStream(file))) {
            for (int i = 0; i < 131089; i++) {
                if (stream.read() != i % 251) throw new AssertionError("Wrong byte at " + i);
            }
            require(stream.read() == -1, "Additional bytes appended");
        }
    }

    private void exercise() throws Exception {
        CountDownLatch loaded = new CountDownLatch(1);
        ui(() -> {
            Context context = getTargetContext();
            page = new WebView(context);
            page.getSettings().setJavaScriptEnabled(true);
            page.setWebViewClient(new WebViewClient() {
                @Override public void onPageFinished(WebView view, String url) { loaded.countDown(); }
            });
            cookies = CookieManager.getInstance();
            cookies.setAcceptCookie(true);
            store = new WebTransfers(context, UUID.randomUUID().toString(), "default",
                    target -> !target.startsWith(BASE + "denied"));
            page.loadDataWithBaseURL(BASE, "<!doctype html><title>Fixture</title>", "text/html", "utf-8", null);
            return null;
        });
        require(loaded.await(15, TimeUnit.SECONDS), "WebView did not load");
        String id = startTransfer(BASE + "auth?ticket=private#hidden", -1);
        waitFor(id, "completed");
        File saved = ui(() -> store.resolve(id));
        verify(saved);
        File root = saved.getParentFile().getParentFile();
        for (String endpoint : new String[] {"redirect", "short"}) {
            String rejected = startTransfer(BASE + endpoint, -1);
            waitFor(rejected, "failed");
            require(!new File(root, rejected).exists(), "Failed transfer left a destination");
        }

        CountDownLatch ready = new CountDownLatch(1);
        AtomicReference<String> result = new AtomicReference<>();
        runOnMainSync(() -> page.evaluateJavascript(
            "URL.createObjectURL(new Blob([Uint8Array.from({ length: 131089 }, (_, i) => i % 251)]))",
            address -> { result.set(address); ready.countDown(); }));
        require(ready.await(10, TimeUnit.SECONDS), "WebView did not create its Blob");
        String address = (String) new JSONTokener(result.get()).nextValue();
        require(address.startsWith("blob:" + BASE), "Unexpected Blob origin");
        String blob = startTransfer(address, 131089);
        waitFor(blob, "completed");
        File fromPage = ui(() -> store.resolve(blob));
        verify(fromPage);

        String pending = startTransfer(BASE + "pending", -1);
        waitFor(pending, "downloading");
        File temporary = new File(root, pending);
        require(new File(temporary, "incoming.part").isFile(), "Missing partial data");
        runOnMainSync(() -> { store.shutdown(); store.shutdown(); });
        HttpURLConnection release = (HttpURLConnection) new URL(BASE + "release").openConnection();
        try { require(release.getResponseCode() == 204, "Could not release download"); }
        finally { release.disconnect(); }
        require(!temporary.exists() && ui(() -> store.items().length()) == 0, "Retired download was published");
        verify(saved);
        verify(fromPage);
    }
}
