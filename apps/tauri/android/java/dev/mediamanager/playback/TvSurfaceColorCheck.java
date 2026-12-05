package dev.mediamanager.playback;

import android.graphics.Bitmap;
import android.os.Handler;
import android.view.PixelCopy;
import android.view.SurfaceView;

/** Samples both output surfaces at the same paused movie time before accepting an automatic switch. */
final class TvSurfaceColorCheck implements Runnable {
    interface Player {
        boolean ready(boolean direct);
        void switchToDirect();
        void finish(boolean accepted, String reason);
    }

    private final SurfaceView picture;
    private final Handler main;
    private final Player player;
    private final Runnable timeout = () -> complete(false, "Timed out waiting for a settled video frame");
    private int[] reference;
    private boolean settled, closed;

    TvSurfaceColorCheck(SurfaceView picture, Handler main, Player player) {
        this.picture = picture;
        this.main = main;
        this.player = player;
    }

    void start() {
        settled = false;
        main.removeCallbacks(timeout);
        main.postDelayed(timeout, 4500);
        main.postDelayed(this, 100);
    }

    void cancel() {
        closed = true;
        main.removeCallbacks(this);
        main.removeCallbacks(timeout);
    }

    private void complete(boolean accepted, String reason) {
        if (closed) return;
        cancel();
        player.finish(accepted, reason);
    }

    @Override public void run() {
        if (closed) return;
        try {
            if (!player.ready(reference != null)) {
                settled = false;
                main.postDelayed(this, 80);
                return;
            }
            if (!settled) {
                // Allow the selected output to queue its own buffer after the paused seek.
                settled = true;
                main.postDelayed(this, 160);
                return;
            }
            Bitmap bitmap = Bitmap.createBitmap(32, 18, Bitmap.Config.ARGB_8888);
            try {
                PixelCopy.request(picture.getHolder().getSurface(), bitmap, result -> {
                    try {
                        if (closed) return;
                        if (result != PixelCopy.SUCCESS) {
                            main.postDelayed(this, 80);
                            return;
                        }
                        int[] pixels = new int[bitmap.getWidth() * bitmap.getHeight()];
                        bitmap.getPixels(pixels, 0, bitmap.getWidth(), 0, 0, bitmap.getWidth(), bitmap.getHeight());
                        if (reference == null) {
                            reference = pixels;
                            player.switchToDirect();
                            if (!closed) start();
                        } else {
                            boolean matches = TvVideoOutputPolicy.matchColors(reference, pixels);
                            complete(matches, matches ? "Matched the GPU frame" : "Direct colors differ from the GPU frame");
                        }
                    } catch (RuntimeException error) { complete(false, error.toString()); }
                    finally { bitmap.recycle(); }
                }, main);
            } catch (RuntimeException error) { bitmap.recycle(); throw error; }
        } catch (RuntimeException error) { complete(false, error.toString()); }
    }
}
