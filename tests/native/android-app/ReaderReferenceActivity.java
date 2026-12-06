package dev.mediamanager.surfacetest;

import android.app.Activity;
import android.os.Bundle;
import android.webkit.WebView;
import android.widget.Button;
import android.widget.LinearLayout;

public final class ReaderReferenceActivity extends Activity {
    private LinearLayout layout;
    private WebView web;

    @Override public void onCreate(Bundle state) {
        super.onCreate(state);
        layout = new LinearLayout(this);
        layout.setOrientation(LinearLayout.VERTICAL);
        layout.setFitsSystemWindows(true);
        setContentView(layout);

        Button button = new Button(this);
        button.setAllCaps(false);
        button.setText("Native button");
        button.setOnClickListener(v -> button.setText("Native button activated"));
        layout.addView(button);

        web = new WebView(this);
        web.getSettings().setJavaScriptEnabled(true);
        layout.addView(web, new LinearLayout.LayoutParams(-1, 0, 1));
        web.loadDataWithBaseURL(null, "<meta name='viewport' content='width=device-width, initial-scale=1'>"
            + "<button onclick=\"this.textContent='WebView button activated'\">WebView button</button>",
            "text/html", "UTF-8", null);
    }

    @Override public void onDestroy() {
        layout.removeView(web);
        web.destroy();
        super.onDestroy();
    }
}
