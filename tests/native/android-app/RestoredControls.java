package dev.mediamanager.surfacetest;

import android.accessibilityservice.AccessibilityService;
import android.app.Activity;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.IntentFilter;
import android.graphics.Rect;
import android.os.Build;
import android.os.Handler;
import android.os.Looper;
import android.os.SystemClock;
import android.util.Log;
import android.view.accessibility.AccessibilityEvent;
import android.view.accessibility.AccessibilityNodeInfo;
import java.util.LinkedHashMap;
import java.util.Map;

public final class RestoredControls extends AccessibilityService {
    private final Handler handler = new Handler(Looper.getMainLooper());
    private boolean mayReopen;
    private AccessibilityNodeInfo announcedFocus;
    private final BroadcastReceiver requests = new BroadcastReceiver() {
        @Override public void onReceive(Context context, Intent intent) {
            String request = intent.getStringExtra("request"), document = intent.getStringExtra("document");
            if (request == null || document == null) return;
            mayReopen = intent.getBooleanExtra("mayReopen", false);
            announcedFocus = null;
            handler.removeCallbacksAndMessages(null);
            if (Build.VERSION.SDK_INT >= 33) clearCache();
            handler.post(new Check(request, document, intent.getBooleanExtra("activate", false), intent.getStringExtra("reference")));
            setResultCode(Activity.RESULT_OK);
        }
    };

    @Override public void onCreate() {
        super.onCreate();
        IntentFilter filter = new IntentFilter("dev.mediamanager.surfacetest.CHECK_CONTROLS");
        if (Build.VERSION.SDK_INT >= 33) registerReceiver(requests, filter, android.Manifest.permission.DUMP, null, Context.RECEIVER_EXPORTED);
        else registerReceiver(requests, filter, android.Manifest.permission.DUMP, null);
    }

    @Override public void onAccessibilityEvent(AccessibilityEvent event) {
        int type = event.getEventType();
        if (type == AccessibilityEvent.TYPE_VIEW_ACCESSIBILITY_FOCUSED || type == AccessibilityEvent.TYPE_VIEW_CLICKED) {
            AccessibilityNodeInfo source = event.getSource();
            if (type == AccessibilityEvent.TYPE_VIEW_ACCESSIBILITY_FOCUSED) announcedFocus = source;
            Log.i("MMControls", AccessibilityEvent.eventTypeToString(type) + " window=" + event.getWindowId()
                + " text=" + event.getText() + " source=" + (source == null ? null : source.getText()));
        }
        if (!mayReopen || (event.getEventType() != AccessibilityEvent.TYPE_WINDOW_STATE_CHANGED
                && event.getEventType() != AccessibilityEvent.TYPE_WINDOW_CONTENT_CHANGED)) return;
        AccessibilityNodeInfo window = getRootInActiveWindow();
        if (window == null || !"dev.mediamanager.client".equals(String.valueOf(window.getPackageName()))
                || window.findAccessibilityNodeInfosByText("The playback controls closed again.").isEmpty()) return;
        for (AccessibilityNodeInfo button : window.findAccessibilityNodeInfosByText("Reopen player")) {
            if (button.isClickable() && button.performAction(AccessibilityNodeInfo.ACTION_CLICK)) {
                mayReopen = false;
                Log.i("MMControls", "Reopened the controls after a repeated renderer loss");
                return;
            }
        }
    }
    @Override public void onInterrupt() {}
    @Override public void onDestroy() {
        handler.removeCallbacksAndMessages(null);
        unregisterReceiver(requests);
        super.onDestroy();
    }

    private static void recordLabel(Map<String, AccessibilityNodeInfo> labels, CharSequence text, AccessibilityNodeInfo node) {
        if (text == null || text.length() == 0) return;
        // WebView can prepend the current playback time to the slider name.
        if ("android.widget.SeekBar".equals(String.valueOf(node.getClassName())) && text.toString().endsWith(", Seek")) {
            labels.put("Seek", node);
        }
        if (node.isClickable()) labels.put(text.toString(), node);
        else labels.putIfAbsent(text.toString(), node);
    }

    private static void collectLabels(AccessibilityNodeInfo node, Map<String, AccessibilityNodeInfo> labels) {
        if (node.isVisibleToUser()) {
            recordLabel(labels, node.getText(), node);
            recordLabel(labels, node.getContentDescription(), node);
        }
        for (int i = 0; i < node.getChildCount(); i++) {
            AccessibilityNodeInfo child = node.getChild(i);
            if (child != null) collectLabels(child, labels);
        }
    }

    private static AccessibilityNodeInfo pickerItem(Map<String, AccessibilityNodeInfo> labels, String document) {
        AccessibilityNodeInfo item = labels.get(document);
        if (item == null) item = labels.get("Preview the file " + document);
        while (item != null) {
            String id = item.getViewIdResourceName();
            if (id != null && id.endsWith(":id/item_root") && item.isClickable()) return item;
            item = item.getParent();
        }
        return null;
    }

    private static void describe(AccessibilityNodeInfo node, StringBuilder tree, int depth) {
        Rect bounds = new Rect();
        node.getBoundsInScreen(bounds);
        tree.append("\n").append(depth).append(' ').append(node.getClassName()).append(' ')
            .append(node.getText()).append(' ').append(node.getContentDescription()).append(' ')
            .append(bounds.toShortString()).append(" visible=").append(node.isVisibleToUser())
            .append(" children=").append(node.getChildCount());
        for (int i = 0; i < node.getChildCount(); i++) {
            AccessibilityNodeInfo child = node.getChild(i);
            if (child != null) describe(child, tree, depth + 1);
        }
    }

    private final class Check implements Runnable {
        final String request, document, reference;
        final boolean activate;
        final long deadline = SystemClock.uptimeMillis() + 35000;
        boolean focusRequested, focusObserved, focusAnnounced, clicked;
        long nextFocusRequest;

        Check(String request, String document, boolean activate, String reference) {
            this.request = request;
            this.document = document;
            this.activate = activate;
            this.reference = reference;
        }

        @Override public void run() {
            Map<String, AccessibilityNodeInfo> labels = new LinkedHashMap<>();
            AccessibilityNodeInfo window = getRootInActiveWindow();
            AccessibilityNodeInfo focused = findFocus(AccessibilityNodeInfo.FOCUS_ACCESSIBILITY);
            boolean opensPicker = "Open file".equals(reference);
            boolean selectsDocument = document.equals(reference), pauses = "Pause".equals(reference);
            String windowPackage = window == null ? "" : String.valueOf(window.getPackageName());
            if (opensPicker && clicked && windowPackage.endsWith(".documentsui")) {
                Log.i("MMControls", request + " OK");
                return;
            }
            if (selectsDocument && clicked && "dev.mediamanager.client".equals(windowPackage)) {
                collectLabels(window, labels);
                if (labels.containsKey(document) && (labels.containsKey("Pause") || labels.containsKey("Play"))) {
                    Log.i("MMControls", request + " OK");
                    return;
                }
            }
            String targetPackage = reference == null || opensPicker || pauses ? "dev.mediamanager.client" : getPackageName();
            if (window != null && (selectsDocument ? windowPackage.endsWith(".documentsui") : targetPackage.equals(windowPackage))) {
                collectLabels(window, labels);
                AccessibilityNodeInfo target = selectsDocument ? pickerItem(labels, document)
                    : labels.get(reference == null ? "Stop playback" : reference);
                AccessibilityNodeInfo play = labels.get("Play");
                AccessibilityNodeInfo seek = labels.get("Seek");
                boolean ready = reference != null || (play != null && play.isEnabled() && play.isClickable()
                        && seek != null && seek.isEnabled() && "android.widget.SeekBar".equals(String.valueOf(seek.getClassName()))
                        && labels.containsKey(document));
                if (!clicked && ready && target != null && target.refresh() && target.isEnabled() && target.isClickable()) {
                    boolean hasFocus = target.equals(focused) && focused.getWindowId() == window.getWindowId();
                    if (hasFocus) {
                        focusObserved = true;
                        if (!activate) { Log.i("MMControls", request + " OK"); return; }
                    }
                    // A newly attached WebView can report focus before a reader receives its virtual node.
                    if (hasFocus && target.equals(announcedFocus)) {
                        focusAnnounced = true;
                        Log.i("MMControls", "Activating " + focused.getText() + " in window " + focused.getWindowId());
                        clicked = focused.performAction(AccessibilityNodeInfo.ACTION_CLICK);
                    } else if (SystemClock.uptimeMillis() >= nextFocusRequest) {
                        // WebView can replace its initial virtual tree as the screen reader connects.
                        // Resolve the button again until Android has assigned focus to this window.
                        if (target.isAccessibilityFocused()) {
                            target.performAction(AccessibilityNodeInfo.ACTION_CLEAR_ACCESSIBILITY_FOCUS);
                        }
                        focusRequested |= target.performAction(AccessibilityNodeInfo.ACTION_ACCESSIBILITY_FOCUS);
                        nextFocusRequest = SystemClock.uptimeMillis() + 1000;
                    }
                } else if (clicked && target == null && (reference == null ? !labels.containsKey(document) && labels.containsKey("Open file")
                        : pauses ? play != null && labels.containsKey(document) : labels.containsKey(reference + " activated"))) {
                    Log.i("MMControls", request + " OK");
                    return;
                }
            }
            if (SystemClock.uptimeMillis() < deadline) {
                // Chromium can publish its virtual children after the initial WebView-only snapshot.
                if (Build.VERSION.SDK_INT >= 33 && (clicked || labels.size() <= 1)) clearCache();
                handler.postDelayed(this, 250);
                return;
            }
            Rect bounds = new Rect();
            if (window != null) {
                StringBuilder tree = new StringBuilder("Window " + window.getWindowId());
                describe(window, tree, 0);
                Log.i("MMControls", tree.toString());
            }
            AccessibilityNodeInfo stop = labels.get("Stop playback");
            if (labels.containsKey(document) && stop != null && stop.isClickable() && stop.isEnabled()) stop.getBoundsInScreen(bounds);
            Log.i("MMControls", request + " Focus requested=" + focusRequested + ", focused=" + focusObserved
                + ", announced=" + focusAnnounced
                + ", focusedWindow=" + (focused == null ? null : focused.getWindowId())
                + ", click accepted=" + clicked + ", labels=" + labels.keySet()
                + (bounds.isEmpty() ? "" : ", stopPoint=" + bounds.centerX() + "," + bounds.centerY()));
        }
    }
}
