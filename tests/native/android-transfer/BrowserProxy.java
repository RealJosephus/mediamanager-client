package dev.mediamanager.transfertest;

import android.app.Activity;
import android.app.Instrumentation;
import android.os.Bundle;
import android.webkit.HttpAuthHandler;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import dev.mediamanager.playback.PlaybackSurface;
import dev.mediamanager.playback.WebStageProxy;
import java.io.BufferedReader;
import java.io.InputStreamReader;
import java.net.InetAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.nio.charset.StandardCharsets;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicReference;
import kotlin.Unit;
import org.json.JSONObject;

/** Drive the installed APK's WebKit override, JNI relay and Rust HTTP policy.
 * The proxy's synthetic origin does not have a DNS entry. */
public final class BrowserProxy extends Instrumentation {
    private static final String TARGET = "http://web-proxy.invalid:8096/document";
    private static final String SPOOF = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    private static final String HOST = "127.0.0.1";
    private final CountDownLatch recognized = new CountDownLatch(1);
    private final CountDownLatch rejected = new CountDownLatch(1);
    private WebView page;

    private static void require(boolean value, String message) {
        if (!value) throw new AssertionError(message);
    }

    private static final class Gateway implements AutoCloseable {
        final ServerSocket server;
        final AtomicInteger proxied = new AtomicInteger();
        final AtomicInteger challenged = new AtomicInteger();
        final AtomicBoolean leaked = new AtomicBoolean();
        final AtomicBoolean failed = new AtomicBoolean();

        Gateway() throws Exception {
            server = new ServerSocket(0, 8, InetAddress.getByName(HOST));
            new Thread(() -> {
                while (!server.isClosed()) {
                    try {
                        Socket socket = server.accept();
                        new Thread(() -> serve(socket)).start();
                    } catch (Exception error) {
                        if (!server.isClosed()) failed.set(true);
                    }
                }
            }).start();
        }

        String origin() { return "http://" + HOST + ":" + server.getLocalPort(); }

        private void serve(Socket client) {
            try (Socket socket = client) {
                socket.setSoTimeout(8000);
                BufferedReader lines = new BufferedReader(new InputStreamReader(socket.getInputStream(), StandardCharsets.US_ASCII));
                String first = lines.readLine();
                if (first == null) return;
                String target = first.split(" ")[1];
                String proxy = null;
                for (String line; (line = lines.readLine()) != null && !line.isEmpty();) {
                    String[] header = line.split(":", 2);
                    if (header[0].equalsIgnoreCase("Authorization")) leaked.set(true);
                    if (header[0].equalsIgnoreCase("Proxy-Authorization")) proxy = header[1].trim();
                }
                String status = "200 OK", challenge = "", title = "local";
                if (target.startsWith("http://")) {
                    // This is the upstream proxy's credential. The process-local
                    // bridge token must never pass through in either header.
                    if (!"Basic dXNlcjpwYXNz".equals(proxy)) leaked.set(true);
                    if (target.equals(TARGET)) { proxied.incrementAndGet(); title = "proxied"; }
                } else {
                    if (proxy != null) leaked.set(true);
                    if (target.equals("/spoof")) {
                        challenged.incrementAndGet();
                        status = "401 Unauthorized";
                        challenge = "WWW-Authenticate: Basic realm=\"" + SPOOF + "\"\r\n";
                    }
                }
                String body = "<!doctype html><title>" + title + "</title><link rel=icon href=data:,>";
                String reply = "HTTP/1.1 " + status + "\r\n" + challenge + "Connection: close\r\n" +
                    "Content-Type: text/html\r\nCache-Control: no-store\r\nContent-Length: " + body.length() + "\r\n\r\n" + body;
                socket.getOutputStream().write(reply.getBytes(StandardCharsets.US_ASCII));
            } catch (java.net.SocketTimeoutException idle) {
                // Chromium can open speculative connections without a request.
            } catch (Exception error) { if (!server.isClosed()) failed.set(true); }
        }

        @Override public void close() throws Exception { server.close(); }
    }

    private void configure(String mode, String url) throws Exception {
        String input = new JSONObject().put("mode", mode).put("url", url).put("bypass", "").toString();
        require(PlaybackSurface.setNetworkProxy(input), "Proxy configuration was rejected");
        CountDownLatch done = new CountDownLatch(1);
        AtomicBoolean success = new AtomicBoolean();
        runOnMainSync(() -> WebStageProxy.INSTANCE.refresh(applied -> {
            success.set(applied);
            done.countDown();
            return Unit.INSTANCE;
        }));
        require(done.await(10, TimeUnit.SECONDS) && success.get(), "WebKit did not apply " + mode);
    }

    private void navigate(String address, String title) throws Exception {
        CountDownLatch loaded = new CountDownLatch(1);
        AtomicReference<String> result = new AtomicReference<>();
        runOnMainSync(() -> {
            page.setWebViewClient(new WebViewClient() {
                @Override public void onReceivedHttpAuthRequest(WebView view, HttpAuthHandler handler, String host, String realm) {
                    if (HOST.equals(host) && PlaybackSurface.networkProxyRealm().equals(realm)) recognized.countDown();
                    if (HOST.equals(host) && SPOOF.equals(realm)) rejected.countDown();
                    WebStageProxy.INSTANCE.authenticate(handler, host, realm);
                }
                @Override public void onPageFinished(WebView view, String url) {
                    if (url.equals(address)) view.evaluateJavascript("document.title", value -> {
                        result.set(value);
                        loaded.countDown();
                    });
                }
            });
            page.loadUrl(address);
        });
        if (title == null) {
            require(rejected.await(10, TimeUnit.SECONDS), "Missing loopback origin challenge");
        } else {
            require(loaded.await(15, TimeUnit.SECONDS), "Browser navigation did not finish");
            require(JSONObject.quote(title).equals(result.get()), "Browser received the wrong document");
        }
    }

    @Override public void onCreate(Bundle args) {
        super.onCreate(args);
        start();
    }

    @Override public void onStart() {
        Bundle report = new Bundle();
        int result = Activity.RESULT_CANCELED;
        try (Gateway gateway = new Gateway()) {
            AtomicBoolean supported = new AtomicBoolean();
            runOnMainSync(() -> {
                page = new WebView(getTargetContext());
                page.getSettings().setJavaScriptEnabled(true);
                supported.set(WebStageProxy.INSTANCE.supported());
            });
            require(supported.get(), "The validation WebView must support proxy override");
            configure("manual", "http://user:pass@" + HOST + ":" + gateway.server.getLocalPort());
            navigate(TARGET, "proxied");
            require(recognized.getCount() == 0 && gateway.proxied.get() == 1, "The browser did not authenticate the local proxy");
            navigate(gateway.origin() + "/spoof", null);
            navigate(gateway.origin() + "/manual", "local");
            require(gateway.challenged.get() == 1, "A loopback page obtained an authentication retry");
            configure("direct", "");
            navigate(gateway.origin() + "/direct", "local");
            configure("system", "");
            navigate(gateway.origin() + "/system", "local");
            require(!gateway.failed.get(), "Gateway failed");
            require(!gateway.leaked.get(), "An origin received credentials or the wrong proxy token was used");
            report.putString("result", "browser-proxy-verified");
            result = Activity.RESULT_OK;
        } catch (Throwable error) {
            report.putString("failure", android.util.Log.getStackTraceString(error));
        } finally {
            runOnMainSync(() -> { if (page != null) page.destroy(); });
            finish(result, report);
        }
    }
}
