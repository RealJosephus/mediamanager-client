package dev.mediamanager.playback;

public final class WebIdentityTest {
    private static void equal(Object expected, Object result) {
        if (!expected.equals(result)) throw new AssertionError("Expected " + expected + ", got " + result);
    }

    public static void main(String[] args) {
        String platform = "Mozilla/5.0 (Linux; Android 15; Pixel Build/ABC";
        String engine = " AppleWebKit/537.36 (KHTML, like Gecko)";
        String version = " Chrome/144.0.7534.3";
        String suffix = " Safari/537.36";
        String phone = platform + "; wv)" + engine + " Version/4.0" + version + " Mobile" + suffix;
        String reduced = "Mozilla/5.0 (Linux; Android 10; K)";
        String mobile = reduced + engine + version + " Mobile" + suffix;
        equal(mobile, WebIdentity.agent(phone, false));
        equal(mobile, WebIdentity.agent(phone.replace("Pixel", "Moto (2025)"), "auto"));
        equal(mobile, WebIdentity.agent(phone, "mobile"));
        equal(mobile, WebIdentity.agent(mobile, false));
        equal("Mozilla/5.0 (X11; Linux x86_64)" + engine + version + suffix, WebIdentity.agent(phone, true));
        equal(mobile, WebIdentity.agent(mobile + " dev.mediamanager.client/1.0", false));
        String tablet = "Mozilla/5.0 (Linux; Android 13)" + engine + version + suffix;
        equal(mobile, WebIdentity.agent(tablet, "mobile"));
        equal(WebIdentity.agent(phone, true), WebIdentity.agent(phone, "hybrid-watch"));
        equal(WebIdentity.agent(phone, true), WebIdentity.agent(phone, "desktop"));
        equal(reduced + engine + version + suffix, WebIdentity.agent(tablet, "auto"));
        equal(reduced + engine + version + suffix, WebIdentity.agent(tablet + " AndroidWebView/144.0.7534.3", false));
        equal(reduced + engine + version + suffix, WebIdentity.agent(tablet + " WebView2/144 MediaManager-Client/1.0", false));
        equal(true, WebIdentity.hostBrand("MediaManager-Client"));
        equal("Mozilla/5.0 Other/1.0 Version/4.0 Chrome/50.0", WebIdentity.agent(
            "Mozilla/5.0 Other/1.0 Version/4.0 Chrome/50.0", false));
        equal(true, WebIdentity.hostBrand("Android WebView"));
        equal(false, WebIdentity.hostBrand("Chromium"));
        equal(false, WebIdentity.hostBrand("Not A(Brand"));
    }
}
