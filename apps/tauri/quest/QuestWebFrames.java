// SPDX-License-Identifier: GPL-3.0-or-later
package dev.mediamanager.playback;

import android.graphics.Canvas;
import android.graphics.Color;
import android.graphics.PorterDuff;
import android.graphics.Typeface;
import android.os.Bundle;
import android.os.RemoteException;
import android.text.Layout;
import android.text.StaticLayout;
import android.text.TextPaint;
import android.text.TextUtils;
import android.view.Surface;

/** The flat process owns the WebView, clock and audio. Only the compositor
 * surface and bounded playback state cross the private process boundary. */
final class QuestWebFrames implements AutoCloseable {
    private final QuestStreamLease.Client client;
    private final Surface captions;
    private String previous;

    QuestWebFrames(QuestStreamLease.Client client, Surface captions) {
        this.client = client;
        this.captions = captions;
    }

    void attach(Surface surface) throws RemoteException {
        if (client.screen(QuestStreamLease.ATTACH, surface, 0) == null)
            throw new IllegalStateException("The web viewport is unavailable");
    }

    void send(int action, double value) throws RemoteException {
        if (client.screen(action, null, value) == null) throw new IllegalStateException("The web viewport closed");
    }

    Bundle read() throws RemoteException {
        Bundle state = client.screen(QuestStreamLease.READ, null, 0);
        if (state != null && captions != null) {
            String text = state.getString("caption", "");
            if (!text.equals(previous)) {
                draw(captions, text);
                previous = text;
            }
        }
        return state;
    }

    static void draw(Surface captions, String text) {
        Canvas canvas = captions.lockCanvas(null);
        try {
            canvas.drawColor(Color.TRANSPARENT, PorterDuff.Mode.CLEAR);
            if (text.isEmpty()) return;
            int width = canvas.getWidth(), height = canvas.getHeight();
            TextPaint paint = new TextPaint(TextPaint.ANTI_ALIAS_FLAG | TextPaint.SUBPIXEL_TEXT_FLAG);
            paint.setTypeface(Typeface.create("sans-serif-medium", Typeface.NORMAL));
            paint.setColor(Color.WHITE);
            paint.setTextSize(Math.min(width / 30f, height / 5f));
            paint.setShadowLayer(paint.getTextSize() * .07f, 0, 2, Color.BLACK);
            StaticLayout lines = StaticLayout.Builder.obtain(text, 0, Math.min(text.length(), 4096), paint, width * 9 / 10)
                .setAlignment(Layout.Alignment.ALIGN_CENTER).setMaxLines(3).setEllipsize(TextUtils.TruncateAt.END)
                .setIncludePad(true).build();
            canvas.translate((width - lines.getWidth()) / 2f, (height - lines.getHeight()) / 2f);
            lines.draw(canvas);
        } finally { captions.unlockCanvasAndPost(canvas); }
    }

    @Override public void close() {
        try { client.screen(QuestStreamLease.DETACH, null, 0); }
        catch (RemoteException ignored) { /* The owning process has already ended. */ }
    }
}
