package dev.mediamanager.surfacetest;

import android.accessibilityservice.AccessibilityServiceInfo;
import android.app.Activity;
import android.app.Instrumentation;
import android.app.UiAutomation;
import android.graphics.Rect;
import android.os.Bundle;
import android.os.SystemClock;
import android.view.accessibility.AccessibilityNodeInfo;
import java.util.LinkedHashMap;
import java.util.Map;

public final class RestoredControls extends Instrumentation {
    private String document;

    @Override public void onCreate(Bundle arguments) {
        super.onCreate(arguments);
        document = arguments.getString("document");
        start();
    }

    private static void recordLabel(Map<String, AccessibilityNodeInfo> labels, CharSequence text, AccessibilityNodeInfo node) {
        if (text == null || text.length() == 0) return;
        if (node.isClickable()) labels.put(text.toString(), node);
        else labels.putIfAbsent(text.toString(), node);
    }

    private static void collectLabels(AccessibilityNodeInfo node, Map<String, AccessibilityNodeInfo> labels) {
        if (node.isVisibleToUser()) {
            recordLabel(labels, node.getText(), node);
            recordLabel(labels, node.getContentDescription(), node);
        }
        // Walk the WebView's virtual children just as UIAutomator does when dumping a window.
        for (int i = 0; i < node.getChildCount(); i++) {
            AccessibilityNodeInfo child = node.getChild(i);
            if (child != null) collectLabels(child, labels);
        }
    }

    @Override public void onStart() {
        Bundle result = new Bundle();
        UiAutomation automation = getUiAutomation(UiAutomation.FLAG_DONT_SUPPRESS_ACCESSIBILITY_SERVICES);
        AccessibilityServiceInfo service = automation.getServiceInfo();
        service.flags |= AccessibilityServiceInfo.FLAG_REQUEST_TOUCH_EXPLORATION_MODE;
        automation.setServiceInfo(service);
        long deadline = SystemClock.uptimeMillis() + 35000;
        Map<String, AccessibilityNodeInfo> labels = new LinkedHashMap<>();
        boolean focusRequested = false, focusObserved = false, requested = false;
        while (SystemClock.uptimeMillis() < deadline) {
            labels.clear();
            AccessibilityNodeInfo window = automation.getRootInActiveWindow();
            if (window != null && "dev.mediamanager.client".equals(String.valueOf(window.getPackageName()))) {
                collectLabels(window, labels);
                AccessibilityNodeInfo stop = labels.get("Stop playback"), play = labels.get("Play");
                if (!requested && stop != null && stop.refresh() && stop.isClickable() && stop.isEnabled() && play != null && play.isEnabled() && labels.containsKey(document)) {
                    // A screen reader focuses a virtual control before activating it. Read the
                    // focus back from the replacement WebView before sending a single click.
                    if (stop.isAccessibilityFocused()) {
                        focusObserved = true;
                        requested = stop.performAction(AccessibilityNodeInfo.ACTION_CLICK);
                    } else if (!focusRequested) {
                        focusRequested = stop.performAction(AccessibilityNodeInfo.ACTION_ACCESSIBILITY_FOCUS);
                    }
                } else if (requested && stop == null && !labels.containsKey(document) && labels.containsKey("Open file")) {
                    // Keep the accessibility connection alive until the WebView has processed the action.
                    result.putString("stream", "Stopped the restored document");
                    finish(Activity.RESULT_OK, result);
                    return;
                }
            }
            SystemClock.sleep(250);
        }
        AccessibilityNodeInfo stop = labels.get("Stop playback");
        if (labels.containsKey(document) && stop != null && stop.isClickable() && stop.isEnabled()) {
            Rect bounds = new Rect();
            stop.getBoundsInScreen(bounds);
            if (!bounds.isEmpty()) result.putString("stopPoint", bounds.centerX() + "," + bounds.centerY());
        }
        result.putString("stream", "The restored player did not close " + document
            + ". Accessibility focus requested: " + focusRequested + ", observed: " + focusObserved
            + ". Stop accepted: " + requested + ". Visible labels: " + labels.keySet());
        finish(Activity.RESULT_CANCELED, result);
    }
}
