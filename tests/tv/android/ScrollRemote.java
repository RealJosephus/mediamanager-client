package dev.mediamanager.tv.fixtures;

import android.app.Activity;
import android.app.Instrumentation;
import android.app.UiAutomation;
import android.os.Bundle;
import android.os.SystemClock;
import android.view.InputDevice;
import android.view.KeyCharacterMap;
import android.view.KeyEvent;

public final class ScrollRemote extends Instrumentation {
    private boolean reverse;
    @Override public void onCreate(Bundle arguments) {
        super.onCreate(arguments);
        reverse = arguments != null && "up".equals(arguments.getString("direction"));
        start();
    }

    @Override public void onStart() {
        Bundle result = new Bundle();
        try {
            UiAutomation input = getUiAutomation(UiAutomation.FLAG_DONT_SUPPRESS_ACCESSIBILITY_SERVICES);
            long next = SystemClock.uptimeMillis();
            for (int i = 0; i < 36; i++) {
                SystemClock.sleep(Math.max(0, next - SystemClock.uptimeMillis()));
                long down = SystemClock.uptimeMillis();
                for (int action : new int[]{KeyEvent.ACTION_DOWN, KeyEvent.ACTION_UP}) {
                    KeyEvent key = new KeyEvent(down, SystemClock.uptimeMillis(), action, reverse ? KeyEvent.KEYCODE_DPAD_UP : KeyEvent.KEYCODE_DPAD_DOWN,
                        0, 0, KeyCharacterMap.VIRTUAL_KEYBOARD, 0, 0, InputDevice.SOURCE_DPAD);
                    if (!input.injectInputEvent(key, true)) throw new IllegalStateException("The remote key was rejected");
                }
                next = down + 110;
            }
            result.putString("stream", "Delivered 36 D-pad presses");
            finish(Activity.RESULT_OK, result);
        } catch (Exception error) {
            result.putString("stream", error.toString());
            finish(Activity.RESULT_CANCELED, result);
        }
    }
}
