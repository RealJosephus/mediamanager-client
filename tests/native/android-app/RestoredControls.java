package dev.mediamanager.surfacetest;

import android.app.Activity;
import android.app.Instrumentation;
import android.app.UiAutomation;
import android.os.Bundle;
import android.os.SystemClock;
import android.view.accessibility.AccessibilityNodeInfo;

public final class RestoredControls extends Instrumentation {
    private String document;

    @Override public void onCreate(Bundle arguments) {
        super.onCreate(arguments);
        document = arguments.getString("document");
        start();
    }

    private static AccessibilityNodeInfo control(AccessibilityNodeInfo root, String label) {
        for (AccessibilityNodeInfo node : root.findAccessibilityNodeInfosByText(label)) {
            if (node.isVisibleToUser() && node.isEnabled() &&
                (label.equals(String.valueOf(node.getText())) || label.equals(String.valueOf(node.getContentDescription())))) return node;
        }
        return null;
    }

    @Override public void onStart() {
        Bundle result = new Bundle();
        UiAutomation automation = getUiAutomation(UiAutomation.FLAG_DONT_SUPPRESS_ACCESSIBILITY_SERVICES);
        long deadline = SystemClock.uptimeMillis() + 35000;
        while (SystemClock.uptimeMillis() < deadline) {
            AccessibilityNodeInfo window = automation.getRootInActiveWindow();
            if (window != null && window.refresh() && "dev.mediamanager.client".equals(String.valueOf(window.getPackageName()))) {
                AccessibilityNodeInfo stop = control(window, "Stop playback");
                if (stop != null && control(window, "Play") != null && control(window, document) != null &&
                    stop.performAction(AccessibilityNodeInfo.ACTION_CLICK)) {
                    result.putString("stream", "Stopped the restored document");
                    finish(Activity.RESULT_OK, result);
                    return;
                }
            }
            SystemClock.sleep(250);
        }
        result.putString("stream", "The restored player did not expose working controls for " + document);
        finish(Activity.RESULT_CANCELED, result);
    }
}
