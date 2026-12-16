package dev.mediamanager.playback;

import java.util.Locale;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/** Browser UI only. Never used for playback API clients, native fetch, or the player UI. */
final class WebIdentity {
    private static final Pattern ANDROID = Pattern.compile("(?i)\\([^()]*?\\bAndroid\\b(?:[^\\r\\n]*?\\)(?=\\s+AppleWebKit/)|[^()]*\\))");
    private static final Pattern EMBEDDED = Pattern.compile("(?i);\\s*wv(?=\\s*[;)])");
    private static final Pattern HOST = Pattern.compile(
        "(?i)(?:^|\\s)(?:AndroidWebView|WebView2?|WKWebView|EdgWebView2?|Tauri|Wry|MediaManager(?:-Client)?|dev\\.mediamanager\\.client)(?:/[^\\s]+)?(?=\\s|$)");

    private WebIdentity() {}

    static boolean hostBrand(String value) {
        String brand = value.toLowerCase(Locale.ROOT);
        return brand.contains("webview") || brand.equals("dev.mediamanager.client")
            || brand.equals("tauri") || brand.equals("wry") || brand.equals("mediamanager")
            || brand.equals("mediamanager-client");
    }

    static String agent(String supplied, String mode) {
        String clean = agent(supplied, mode.equals("desktop") || mode.equals("hybrid-watch"));
        if (mode.equals("mobile") && !clean.contains(" Mobile Safari/") && ANDROID.matcher(clean).find()) {
            return clean.replace(" Safari/", " Mobile Safari/");
        }
        return clean;
    }

    static String agent(String supplied, boolean desktop) {
        // Preserve the actual Chromium and WebKit versions supplied by this device.
        Matcher embedded = EMBEDDED.matcher(supplied);
        String agent = embedded.find()
            ? embedded.replaceAll("").replace(" Version/4.0 Chrome/", " Chrome/")
            : supplied;
        agent = ANDROID.matcher(agent).replaceFirst(desktop ? "(X11; Linux x86_64)" : "(Linux; Android 10; K)");
        if (desktop) agent = agent.replace(" Mobile Safari/", " Safari/");
        return HOST.matcher(agent).replaceAll("").replaceAll(" {2,}", " ").trim();
    }
}
