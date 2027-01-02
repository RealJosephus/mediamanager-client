package dev.mediamanager.tv.fixtures;

import android.accessibilityservice.AccessibilityServiceInfo;
import android.app.Activity;
import android.app.Instrumentation;
import android.app.UiAutomation;
import android.graphics.Rect;
import android.net.LocalServerSocket;
import android.net.LocalSocket;
import android.os.Bundle;
import android.os.SystemClock;
import android.util.Xml;
import android.view.accessibility.AccessibilityNodeInfo;
import android.view.accessibility.AccessibilityWindowInfo;
import java.io.DataOutputStream;
import java.io.IOException;
import java.io.StringWriter;
import java.nio.charset.StandardCharsets;
import org.xmlpull.v1.XmlSerializer;

/** Snapshot the foreground app without waiting for its playback clock to go idle. */
public final class ReadWindow extends Instrumentation {
    private boolean waitForGallery;
    private String reader;

    @Override public void onCreate(Bundle arguments) {
        super.onCreate(arguments);
        waitForGallery = arguments != null && "true".equals(arguments.getString("gallery"));
        reader = arguments == null ? null : arguments.getString("reader");
        start();
    }

    @Override public void onStart() {
        Bundle result = new Bundle();
        try {
            UiAutomation automation = getUiAutomation(UiAutomation.FLAG_DONT_SUPPRESS_ACCESSIBILITY_SERVICES);
            AccessibilityServiceInfo info = automation.getServiceInfo();
            info.flags |= AccessibilityServiceInfo.FLAG_INCLUDE_NOT_IMPORTANT_VIEWS
                    | AccessibilityServiceInfo.FLAG_RETRIEVE_INTERACTIVE_WINDOWS;
            automation.setServiceInfo(info);
            if (reader == null) result.putString("window", snapshot(automation, waitForGallery));
            else observe(automation);
            finish(Activity.RESULT_OK, result);
        } catch (Exception error) {
            result.putString("stream", error.toString());
            finish(Activity.RESULT_CANCELED, result);
        }
    }

    // One observer per remote-control scenario. Only the emulator's ADB
    // shell can request a snapshot. All input still goes through the D-pad.
    private void observe(UiAutomation automation) throws Exception {
        if (!reader.matches("mm-tv-[a-f0-9]{32}")) throw new IOException("Invalid window reader");
        try (LocalServerSocket server = new LocalServerSocket(reader);
             LocalSocket client = server.accept()) {
            int uid = client.getPeerCredentials().getUid();
            if (uid != 2000 && uid != 0) throw new IOException("Expected an ADB connection");
            client.setSoTimeout(90000);
            DataOutputStream output = new DataOutputStream(client.getOutputStream());
            output.writeByte(1);
            output.flush();
            for (;;) {
                int request = client.getInputStream().read();
                if (request == -1) return;
                if (request != 0 && request != 1) throw new IOException("Unknown snapshot request");
                // Let the key commit to Fabric, then read the current window.
                // Never reuse a cached node from before a dialog or a scroll.
                SystemClock.sleep(200);
                if (!automation.clearCache()) throw new IOException("Could not clear the accessibility cache");
                byte[] xml = snapshot(automation, request == 1).getBytes(StandardCharsets.UTF_8);
                output.writeInt(xml.length);
                output.write(xml);
                output.flush();
            }
        }
    }

    private static String snapshot(UiAutomation automation, boolean waitForGallery) throws Exception {
        if (waitForGallery) automation.waitForIdle(1000, 10000);
        AccessibilityNodeInfo root = automation.getRootInActiveWindow();
        long deadline = SystemClock.uptimeMillis() + 2000;
        while (root == null && SystemClock.uptimeMillis() < deadline) {
            SystemClock.sleep(50);
            root = automation.getRootInActiveWindow();
        }
        if (root == null) throw new IllegalStateException("No active accessibility window");
        StringWriter output = new StringWriter();
        XmlSerializer xml = Xml.newSerializer();
        xml.setOutput(output);
        xml.startTag(null, "hierarchy");
        xml.attribute(null, "package", String.valueOf(root.getPackageName()));
        boolean keyboard = false;
        int keyboardTop = Integer.MAX_VALUE;
        for (AccessibilityWindowInfo window : automation.getWindows()) {
            if (window.getType() == AccessibilityWindowInfo.TYPE_INPUT_METHOD) {
                Rect keyboardBounds = new Rect();
                window.getBoundsInScreen(keyboardBounds);
                if (!keyboardBounds.isEmpty()) {
                    keyboard = true;
                    // Some keyboards expose only a full-window surface.
                    if (keyboardBounds.top > 0) keyboardTop = Math.min(keyboardTop, keyboardBounds.top);
                }
            }
        }
        xml.attribute(null, "keyboard", Boolean.toString(keyboard));
        if (keyboardTop != Integer.MAX_VALUE) xml.attribute(null, "keyboard-top", Integer.toString(keyboardTop));
        writeNode(xml, root);
        xml.endTag(null, "hierarchy");
        xml.flush();
        return output.toString();
    }

    private static void writeNode(XmlSerializer xml, AccessibilityNodeInfo node) throws IOException {
        Rect bounds = new Rect();
        node.getBoundsInScreen(bounds);
        xml.startTag(null, "node");
        xml.attribute(null, "class", String.valueOf(node.getClassName()));
        xml.attribute(null, "bounds", bounds.toShortString());
        xml.attribute(null, "focusable", Boolean.toString(node.isFocusable()));
        xml.attribute(null, "focused", Boolean.toString(node.isFocused()));
        if ("android.widget.ScrollView".equals(String.valueOf(node.getClassName()))) {
            xml.attribute(null, "scroll-forward", Boolean.toString(node.getActionList().contains(
                    AccessibilityNodeInfo.AccessibilityAction.ACTION_SCROLL_FORWARD)));
            xml.attribute(null, "scroll-backward", Boolean.toString(node.getActionList().contains(
                    AccessibilityNodeInfo.AccessibilityAction.ACTION_SCROLL_BACKWARD)));
        }
        xml.attribute(null, "checked", Boolean.toString(node.isChecked()));
        if (node.getContentDescription() != null) xml.attribute(null, "content-desc", node.getContentDescription().toString());
        // Verify hardware input without putting even briefly unmasked
        // password or recovery characters in the diagnostic hierarchy.
        if (node.isPassword()) {
            CharSequence value = node.getText();
            xml.attribute(null, "secret-length", Integer.toString(value == null ? 0 : value.length()));
        } else if (node.getText() != null) {
            xml.attribute(null, "text", node.getText().toString());
            if (node.isFocused() && node.isEditable()) {
                xml.attribute(null, "selection-start", Integer.toString(node.getTextSelectionStart()));
                xml.attribute(null, "selection-end", Integer.toString(node.getTextSelectionEnd()));
            }
        }
        for (int i = 0; i < node.getChildCount(); i++) {
            AccessibilityNodeInfo child = node.getChild(i);
            if (child != null && child.isVisibleToUser()) writeNode(xml, child);
        }
        xml.endTag(null, "node");
    }
}
