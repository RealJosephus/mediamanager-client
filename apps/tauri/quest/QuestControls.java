// SPDX-License-Identifier: GPL-3.0-or-later
package dev.mediamanager.playback;

import android.graphics.Bitmap;
import android.graphics.Canvas;
import android.graphics.Color;
import android.graphics.Paint;
import android.graphics.Path;
import android.graphics.PixelFormat;
import android.graphics.PorterDuff;
import android.graphics.RectF;
import android.graphics.Typeface;
import android.media.Image;
import android.media.ImageReader;
import android.os.SystemClock;
import android.view.Surface;
import java.nio.ByteBuffer;
import java.util.ArrayList;
import java.util.Locale;
import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

/** One instance per decoder, on the OpenXR render thread. All geometry uses panel logical pixels. */
final class QuestControls implements AutoCloseable {
    static final int WIDTH = 1152, HEIGHT = 240, CAPTIONS = 648;
    // session.c passes both controllers through one captured pointer.
    static final int HIT = 1, DOWN = 2, HELD = 4, UP = 8, WAKE = 16, BACK = 32, CANCEL = 64;
    static final int SUPPORTS_ROOM = 128, ROOM = 256, SUPPORTS_DEPTH = 512, DEPTH = 1024, SPATIAL = 2048;
    static final int DISPLAY = 1, SUBMENU = 2, CENTER = 4, BACKGROUND = 8, CONVERT = 16, TOGGLE = 32, EXIT = 64;
    private static final int TIMELINE = 1, PLAY = 2, EARLIER = 3, BACK_TEN = 4, NEXT_TEN = 5, LATER = 6,
        CHAPTERS = 7, AUDIO = 8, SUBTITLES = 9, PASSTHROUGH = 10, DEPTH_TOGGLE = 11, RECENTER = 12, RETURN = 13,
        PREVIOUS = 14, NEXT = 15, DISMISS = 16, SECONDARY = 17, LAYOUT = 18, CAPTIONS_MENU = 19, OPTION = 20;
    private static final int INK = 0xffe5e5ea;
    private static final int PAGE_SIZE = 6;
    private static final float START = 146, END = WIDTH - START;
    private final Paint paint = new Paint(Paint.ANTI_ALIAS_FLAG | Paint.FILTER_BITMAP_FLAG);
    private final ArrayList<Button> buttons = new ArrayList<>();
    private final ArrayList<Choice> chapters = new ArrayList<>(), audio = new ArrayList<>(), subtitles = new ArrayList<>();
    private final ArrayList<Choice> second = new ArrayList<>(), settings = new ArrayList<>();
    private boolean collision;
    private final boolean shared;
    private final QuestTracks selection;
    private ImageReader captions;
    private Bitmap bitmap;
    private ByteBuffer packed;
    private long revision, interaction = -10000, lastFrame = -10000, errorUntil;
    private int previousAlpha, capture, menu, page, lastFlags = -1, alpha, lastProgress = -1, hovered;
    private boolean lastPaused, lastSeekable, painted, dirty, aimed, rebuild;
    private float lastX, lastY, ratio;
    private double pending = Double.NaN;

    private static final class Choice {
        final String text;
        final double value;
        final boolean selected;
        Choice(String text, double value, boolean selected) { this.text = text; this.value = value; this.selected = selected; }
    }

    private static final class Button {
        final RectF rect;
        final int id;
        final String text;
        final boolean selected;
        Button(int id, RectF rect, String text, boolean selected) {
            this.id = id; this.rect = rect; this.text = text; this.selected = selected;
        }
    }

    private final JSONObject labels;
    private final Locale uiLocale;
    private final boolean rtl;

    QuestControls(boolean shared, String snapshot, QuestTracks selection) {
        this.selection = selection;
        JSONObject data = null;
        if (snapshot != null && snapshot.length() <= 8192) {
            try { data = new JSONObject(snapshot); } catch (JSONException ignored) { }
        }
        labels = data == null ? new JSONObject() : data;
        uiLocale = Locale.forLanguageTag(word("locale", "en-US"));
        rtl = labels.optBoolean("rtl", false);
        this.shared = shared;
        paint.setTypeface(Typeface.create("sans-serif-medium", Typeface.NORMAL));
        paint.setTextLocale(uiLocale);
        paint.setTextAlign(Paint.Align.CENTER);
    }

    String word(String key, String fallback) {
        Object value = labels.opt(key);
        if (!(value instanceof String)) return fallback;
        String text = ((String) value).trim();
        return text.isEmpty() || text.length() > 256 ? fallback : text;
    }

    Surface captureCaptions(int width, int height) {
        if (!shared) throw new IllegalStateException("A dedicated subtitle layer is active");
        captions = ImageReader.newInstance(width, height, PixelFormat.RGBA_8888, 3);
        bitmap = Bitmap.createBitmap(width, height, Bitmap.Config.ARGB_8888);
        packed = ByteBuffer.allocateDirect(width * height * 4);
        return captions.getSurface();
    }

    private boolean sampleCaptions() {
        if (captions == null) return false;
        try (Image image = captions.acquireLatestImage()) {
            if (image == null) return false;
            Image.Plane plane = image.getPlanes()[0];
            ByteBuffer source = plane.getBuffer();
            int bytes = bitmap.getWidth() * 4;
            if (plane.getPixelStride() != 4 || image.getWidth() != bitmap.getWidth() || image.getHeight() != bitmap.getHeight())
                throw new IllegalStateException("Invalid caption surface");
            if (plane.getRowStride() != bytes) {
                packed.clear();
                int limit = source.limit();
                for (int row = 0; row < bitmap.getHeight(); row++) {
                    int start = row * plane.getRowStride();
                    source.limit(limit).position(start);
                    source.limit(start + bytes);
                    packed.put(source);
                }
                packed.flip();
                source = packed;
            }
            bitmap.copyPixelsFromBuffer(source);
            return true;
        }
    }

    void clearTracks() {
        revision = 0;
        audio.clear();
        subtitles.clear();
        second.clear();
        settings.clear();
        collision = false;
        chapters.clear();
        capture = menu = page = 0;
        rebuild = true;
    }

    void collision(boolean value) {
        if (value && !collision) interaction = SystemClock.uptimeMillis();
        if (value != collision) dirty = true;
        collision = value;
    }

    private String externalTitle(int id) {
        return word("externalSubtitles", "External subtitles") + " " + (QuestTracks.SIDECAR - id + 1);
    }

    void tracks(long player, long current) {
        if (current == 0 || current == revision) return;
        try {
            JSONObject data = new JSONObject(PlaybackSurface.trackList(player));
            if (data.getLong("revision") != current) return;
            audio.clear(); subtitles.clear(); second.clear(); chapters.clear();
            JSONArray rows = data.getJSONArray("tracks");
            for (int i = 0; i < rows.length(); ++i) {
                JSONObject row = rows.getJSONObject(i);
                boolean caption = "subtitle".equals(row.getString("kind"));
                String name = row.isNull("title") ? "" : row.getString("title").trim();
                String language = row.isNull("language") ? "" : row.getString("language").trim();
                int id = row.getInt("id");
                if (name.isEmpty()) name = (caption ? word("subtitles", "Subtitles") : word("audio", "Audio")) + " " + id;
                if (!language.isEmpty() && !language.equalsIgnoreCase("und")) {
                    String localized = Locale.forLanguageTag(language).getDisplayLanguage(uiLocale);
                    name += " · " + (localized.isEmpty() ? language : localized);
                }
                if (caption && selection.stableId(id) < 0) name = externalTitle(selection.stableId(id));
                (caption ? subtitles : audio).add(new Choice(name, id, row.getBoolean("selected")));
                if (caption) second.add(new Choice(name, id, row.optBoolean("selectedSecondary")));
            }
            for (int n = 0; n < 2; n++) if (selection.availableSidecar(n)) {
                int id = QuestTracks.SIDECAR - n;
                Choice option = new Choice(externalTitle(id), id, false);
                subtitles.add(option);
                second.add(option);
            }
            if (!subtitles.isEmpty()) {
                subtitles.add(0, new Choice(word("off", "Off"), 0, selection.state().primary == 0));
                second.add(0, new Choice(word("off", "Off"), 0, selection.state().secondary == 0));
            }
            readSettings();
            rows = data.optJSONArray("chapters");
            for (int i = 0; rows != null && i < rows.length(); ++i) {
                JSONObject item = rows.getJSONObject(i);
                double start = item.getDouble("start");
                chapters.add(new Choice(time(start) + "   " + item.optString("title", ""), start, false));
            }
            revision = current;
            rebuild = true;
        } catch (RuntimeException | JSONException error) {
            errorUntil = SystemClock.uptimeMillis() + 2200;
        }
    }

    private static final String[] MODES = { "auto", "original", "split", "bar" };
    private static final String[] LOCKS = { "none", "primary", "secondary" };

    private void readSettings() {
        settings.clear();
        SubtitleState state = selection.state();
        if (state.layout == null) return;
        String[] modes = { word("layoutAuto", "Automatic"), word("layoutOriginal", "Original"),
            word("layoutSplit", "Split"), word("layoutBar", "Subtitle bar") };
        for (int i = 0; i < MODES.length; i++)
            settings.add(new Choice(modes[i], i, MODES[i].equals(state.layout.optString("mode"))));
        settings.add(new Choice(word("swapSubtitles", "Swap subtitles"), 4, false));
        settings.add(new Choice(word("reset", "Reset"), 5, false));
        String[] locks = { word("lockNone", "None"), word("lockPrimary", "Primary"), word("lockSecondary", "Secondary") };
        for (int i = 0; i < LOCKS.length; i++)
            settings.add(new Choice(word("subtitleLock", "Lock") + " · " + locks[i], i + 6,
                LOCKS[i].equals(state.layout.optString("lock"))));
        // Pages use three buttons for each value: decrease, reset, increase.
        settings.add(new Choice(word("swapSubtitles", "Swap subtitles"), 4, false));
        settings.add(new Choice(word("subtitles", "Subtitles"), 9, false));
        settings.add(new Choice(word("secondarySubtitleTrack", "Secondary subtitles"), 10, false));
        adjustment(11, word("subtitleDelay", "Subtitle delay"), (int)state.primaryDelay, " ms", 50);
        adjustment(14, word("secondarySubtitleDelay", "Secondary delay"), (int)state.secondaryDelay, " ms", 50);
        adjustment(17, word("primaryMargin", "Primary position"), state.layout.optInt("primaryMargin"), "%", 1);
        adjustment(20, word("secondaryMargin", "Secondary position"), state.layout.optInt("secondaryMargin"), "%", 1);
    }

    private void adjustment(int value, String name, int current, String unit, int step) {
        settings.add(new Choice("−" + step + unit + "  " + name, value, false));
        settings.add(new Choice(current + unit + " · " + word("reset", "Reset"), value + 1, false));
        settings.add(new Choice("+" + step + unit + "  " + name, value + 2, false));
    }

    private void setting(long player, int action) {
        SubtitleState state = selection.state();
        if (action < 4) selection.layout(player, revision, "mode", MODES[action]);
        else if (action == 4) selection.swap(player, revision);
        else if (action == 5) {
            selection.delay(player, revision, false, 0);
            selection.delay(player, revision, true, 0);
        } else if (action < 9) selection.layout(player, revision, "lock", LOCKS[action - 6]);
        else if (action < 11) { menu = action == 9 ? SUBTITLES : SECONDARY; page = 0; }
        else if (action < 17) {
            int direction = (action - 11) % 3 - 1;
            boolean secondary = action >= 14;
            double delay = secondary ? state.secondaryDelay : state.primaryDelay;
            selection.delay(player, revision, secondary, direction == 0 ? 0 : delay + direction * 50);
        } else {
            String key = action >= 20 ? "secondaryMargin" : "primaryMargin";
            int direction = (action - 17) % 3 - 1;
            int offset = direction == 0 ? 0 : state.layout.optInt(key) + direction;
            selection.layout(player, revision, key, Math.max(-90, Math.min(90, offset)));
        }
    }

    private ArrayList<Choice> choices() {
        return menu == CHAPTERS ? chapters : menu == AUDIO ? audio : menu == SECONDARY ? second :
            menu == LAYOUT ? settings : subtitles;
    }
    private int selected(double position) {
        ArrayList<Choice> choices = choices();
        for (int i = choices.size() - 1; i >= 0; --i) {
            Choice choice = choices.get(i);
            if (menu == CHAPTERS ? position >= choice.value : choice.selected) return i;
        }
        return -1;
    }

    private void row(int id, int column, int count, int line, String label, boolean selected) {
        if (rtl && (menu != 0 || line != 1)) column = count - column - 1;
        float width = (WIDTH - 32f) / count, left = 16 + column * width, top = 14 + line * 74;
        buttons.add(new Button(id, new RectF(left + 4, top, left + width - 4, top + 64), label, selected));
    }

    private void arrange(int flags, boolean paused, boolean seekable, double position) {
        buttons.clear();
        if (menu != 0) {
            if (menu == CAPTIONS_MENU) {
                row(DISMISS, 0, 4, 0, word("back", "Back"), false);
                row(SUBTITLES, 0, 2, 1, word("subtitles", "Subtitles"), selection.state().primary != 0);
                row(SECONDARY, 1, 2, 1, word("secondarySubtitleTrack", "Secondary subtitles"), selection.state().secondary != 0);
                row(LAYOUT, 0, 1, 2, word("subtitleLayout", "Subtitle layout"), false);
                return;
            }
            ArrayList<Choice> choices = choices();
            int active = selected(position), pages = Math.max(1, (choices.size() + PAGE_SIZE - 1) / PAGE_SIZE);
            page = Math.min(page, pages - 1);
            row(DISMISS, 0, 4, 0, word("back", "Back"), false);
            if (page > 0) row(PREVIOUS, 1, 4, 0, word("previous", "Previous"), false);
            if (menu == SUBTITLES && subtitles.size() > 2)
                row(CAPTIONS_MENU, 2, 4, 0, word("secondarySubtitleTrack", "Secondary subtitles"), selection.state().secondary != 0);
            if (page + 1 < pages) row(NEXT, 3, 4, 0, word("next", "Next"), false);
            for (int n = 0; n < PAGE_SIZE; ++n) {
                int i = PAGE_SIZE * page + n;
                if (i >= choices.size()) break;
                row(OPTION + i, n % 3, 3, n / 3 + 1, choices.get(i).text, menu == LAYOUT ? choices.get(i).selected : i == active);
            }
            return;
        }
        if (seekable) {
            buttons.add(new Button(TIMELINE, new RectF(START - 20, 10, END + 20, 78), "", false));
            row(EARLIER, 0, 5, 1, word("earlier", "−30 s"), false);
            row(BACK_TEN, 1, 5, 1, word("backTen", "−10 s"), false);
            row(NEXT_TEN, 3, 5, 1, word("nextTen", "+10 s"), false);
            row(LATER, 4, 5, 1, word("later", "+30 s"), false);
        }
        row(PLAY, 2, 5, 1, paused ? word("play", "Play") : word("pause", "Pause"), true);
        int[] commands = { CHAPTERS, AUDIO, SUBTITLES, PASSTHROUGH, DEPTH_TOGGLE, RECENTER, RETURN };
        boolean[] available = { seekable && !chapters.isEmpty(), audio.size() > 1, !subtitles.isEmpty() && (flags & SPATIAL) != 0,
            (flags & SUPPORTS_ROOM) != 0, (flags & SUPPORTS_DEPTH) != 0, true, true };
        String[] names = { word("chapters", "Chapters"), word("audio", "Audio"), word("subtitles", "Subtitles"),
            word("room", "Room"), word("depth", "Depth"), word("recenter", "Recenter"), word("exit", "Exit to 2D") };
        int count = 0, column = 0;
        for (boolean active : available) if (active) ++count;
        for (int i = 0; i < commands.length; ++i) if (available[i]) {
            int id = commands[i];
            row(id, column++, count, 2, names[i], (id == PASSTHROUGH && (flags & ROOM) != 0) ||
                (id == DEPTH_TOGGLE && (flags & DEPTH) != 0));
        }
    }

    private int activate(int id, long player, double position, double duration) {
        double seconds;
        switch (id) {
            case PLAY: return TOGGLE;
            case RETURN: return EXIT;
            case RECENTER: return CENTER;
            case PASSTHROUGH: return BACKGROUND;
            case DEPTH_TOGGLE: return CONVERT;
            case CAPTIONS_MENU: case LAYOUT:
                menu = id; page = 0; return 0;
            case AUDIO: case SUBTITLES: case SECONDARY: case CHAPTERS:
                menu = id;
                page = Math.max(0, selected(position)) / PAGE_SIZE;
                return 0;
            case PREVIOUS: page = Math.max(0, page - 1); return 0;
            case NEXT: ++page; return 0;
            case DISMISS:
                menu = menu == CAPTIONS_MENU ? SUBTITLES : menu == SECONDARY || menu == LAYOUT ? CAPTIONS_MENU : 0;
                page = 0; return 0;
            case EARLIER: seconds = position - 30; break;
            case BACK_TEN: seconds = position - 10; break;
            case NEXT_TEN: seconds = position + 10; break;
            case LATER: seconds = position + 30; break;
            case TIMELINE: seconds = ratio * duration; break;
            default:
                if (id < OPTION || id - OPTION >= choices().size()) return 0;
                Choice choice = choices().get(id - OPTION);
                if (menu != CHAPTERS) {
                    boolean settingsChange = menu == LAYOUT;
                    if (settingsChange) setting(player, (int)choice.value);
                    else selection.choose(player, revision, menu != AUDIO, menu == SECONDARY, (int)choice.value);
                    long previous = revision;
                    revision = 0;
                    tracks(player, previous);
                    if (!settingsChange) menu = 0;
                    return 0;
                }
                seconds = choice.value;
                menu = 0;
        }
        double target = Math.min(duration, Math.max(0, seconds));
        if (player != 0) PlaybackSurface.seekTo(player, target);
        pending = target;
        return 0;
    }

    double takeSeek() {
        double time = pending;
        pending = Double.NaN;
        return time;
    }

    private static String time(double seconds) {
        if (!Double.isFinite(seconds) || seconds < 0) return "–:––";
        long n = (long)seconds;
        return n < 3600 ? String.format(Locale.ROOT, "%d:%02d", n / 60, n % 60) :
            String.format(Locale.ROOT, "%d:%02d:%02d", n / 3600, n / 60 % 60, n % 60);
    }

    private void color(int argb) {
        paint.setColor(argb);
        paint.setAlpha(Color.alpha(argb) * alpha / 255);
    }

    private void label(Canvas canvas, String text, float x, float y, float width, int ink) {
        color(ink);
        paint.setTextSize(23);
        if (paint.measureText(text) > width) {
            int length = paint.breakText(text, true, width - paint.measureText("…"), null);
            if (length > 0 && Character.isHighSurrogate(text.charAt(length - 1))) length--;
            text = text.substring(0, length) + "…";
        }
        canvas.drawText(text, x, y - (paint.ascent() + paint.descent()) / 2, paint);
    }

    private void draw(Canvas canvas, float x, float y, boolean hit, double position, double duration, long now) {
        color(0xd90a0a0a);
        canvas.drawRoundRect(0, 0, WIDTH, HEIGHT, 30, 30, paint);
        if (menu == 0) {
            double elapsed = capture == TIMELINE ? ratio * duration : position;
            float fraction = duration > 0 ? (float)Math.min(1, Math.max(0, elapsed / duration)) : 0;
            float cursor = START + fraction * (END - START);
            label(canvas, time(elapsed), 78, 44, 128, INK);
            label(canvas, time(duration > 0 ? duration : -1), WIDTH - 78, 44, 128, INK);
            color(0x55ffffff);
            canvas.drawRoundRect(START, 40, END, 48, 4, 4, paint);
            color(INK);
            canvas.drawRoundRect(START, 40, cursor, 48, 4, 4, paint);
            if (lastSeekable) canvas.drawCircle(cursor, 44, hovered == TIMELINE || capture == TIMELINE ? 12 : 7, paint);
        } else {
            int pages = Math.max(1, (choices().size() + PAGE_SIZE - 1) / PAGE_SIZE);
            String title = menu == CHAPTERS ? word("chapters", "Chapters") :
                menu == AUDIO ? word("audio", "Audio") : menu == SECONDARY ? word("secondarySubtitleTrack", "Secondary subtitles") :
                menu == LAYOUT ? word("subtitleLayout", "Subtitle layout") : word("subtitles", "Subtitles");
            if (menu != CAPTIONS_MENU && !(menu == SUBTITLES && subtitles.size() > 2))
                label(canvas, title + "   " + (page + 1) + " / " + pages, rtl ? WIDTH - 716 : 716, 46, 260, INK);
            else if (menu == CAPTIONS_MENU && collision)
                label(canvas, word("subtitleCollision", "Subtitles overlap"), rtl ? 450 : 700, 46, 760, INK);
        }
        for (Button button : buttons) {
            if (button.id == TIMELINE) continue;
            boolean focus = button.id == hovered;
            int fill = button.selected ? INK : focus ? 0xff4a4a50 : 0xdb27272a;
            color(fill);
            canvas.drawRoundRect(button.rect, 16, 16, paint);
            if (focus) {
                color(Color.WHITE);
                paint.setStyle(Paint.Style.STROKE);
                paint.setStrokeWidth(capture == hovered ? 5 : 2);
                RectF ring = new RectF(button.rect);
                ring.inset(-3, -3);
                canvas.drawRoundRect(ring, 19, 19, paint);
                paint.setStyle(Paint.Style.FILL);
            }
            float cx = button.rect.centerX(), cy = button.rect.centerY();
            int ink = button.selected ? 0xff101012 : INK;
            if (button.id == PLAY) {
                color(ink);
                float left = cx - 52;
                if (lastPaused) {
                    Path triangle = new Path();
                    triangle.moveTo(left, cy - 12);
                    triangle.lineTo(left + 18, cy);
                    triangle.lineTo(left, cy + 12);
                    triangle.close();
                    canvas.drawPath(triangle, paint);
                } else {
                    canvas.drawRect(left, cy - 11, left + 6, cy + 11, paint);
                    canvas.drawRect(left + 11, cy - 11, left + 17, cy + 11, paint);
                }
                cx += 14;
            }
            label(canvas, button.text, cx, cy, button.rect.width() - 24, ink);
        }
        if (now < errorUntil || collision && menu == 0) {
            color(0xff3a1212);
            canvas.drawRoundRect(278, 12, 874, 76, 14, 14, paint);
            label(canvas, now < errorUntil ? word("failure", "Playback control unavailable. Try again.") :
                word("subtitleCollision", "Subtitles overlap"), 576, 44, 570, INK);
        }
        if (hit) {
            color(Color.BLACK); canvas.drawCircle(x, y, 9, paint);
            color(Color.WHITE); canvas.drawCircle(x, y, 6, paint);
        }
    }

    int frame(Surface surface, float x, float y, int flags, long player, double position, double duration, boolean paused, boolean seekable) {
        return frameAt(surface, x, y, flags, player, position, duration, paused, seekable, SystemClock.uptimeMillis());
    }

    int frameAt(Surface surface, float x, float y, int flags, long player, double position, double duration,
                boolean paused, boolean seekable, long now) {
        boolean captionsChanged = sampleCaptions();
        boolean hit = (flags & HIT) != 0;
        int state = flags & (SUPPORTS_ROOM | ROOM | SUPPORTS_DEPTH | DEPTH | SPATIAL);
        int progress = (int)position;
        boolean change = lastPaused != paused || lastSeekable != seekable || lastFlags != state;
        if (rebuild || lastSeekable != seekable || lastFlags != state) capture = 0;
        if (!seekable && menu == CHAPTERS) menu = 0;
        if (rebuild || change || progress != lastProgress && menu == CHAPTERS) {
            arrange(flags, paused, seekable, position);
            dirty = true;
            rebuild = false;
        }
        dirty |= lastProgress != progress;
        lastFlags = state; lastPaused = paused; lastSeekable = seekable; lastProgress = progress;
        if (now - interaction >= 3500 && menu != 0) {
            menu = 0;
            arrange(flags, paused, seekable, position);
        }
        int target = 0;
        if (hit) for (Button button : buttons) if (button.rect.contains(x, y)) { target = button.id; break; }
        boolean moved = hit && (!aimed || Math.abs(lastX - x) + Math.abs(lastY - y) > 5);
        if (moved) { lastX = x; lastY = y; }
        dirty |= aimed != hit || hovered != target || moved;
        aimed = hit;
        hovered = target;
        int result = 0;
        if ((flags & (CANCEL | BACK)) != 0) {
            capture = 0;
            if ((flags & BACK) != 0) { menu = 0; interaction = now; }
            dirty = true;
        } else {
            boolean visible = now - interaction < 3000;
            if (moved || (flags & (WAKE | DOWN | HELD | UP)) != 0) interaction = now;
            if ((flags & DOWN) != 0) { capture = visible ? target : 0; dirty = true; }
            if (capture == TIMELINE && hit) {
                ratio = Math.max(0, Math.min(1, (x - START) / (END - START)));
                dirty = true;
            }
            if ((flags & UP) != 0) {
                if (capture != 0 && (capture == TIMELINE ? seekable && hit && y < 94 : capture == target)) {
                    try { result = activate(capture, player, position, duration); }
                    catch (RuntimeException error) { errorUntil = now + 2200; }
                }
                capture = 0;
                dirty = true;
            }
        }
        if ((flags & (UP | BACK)) != 0) arrange(flags, paused, seekable, position);
        if (menu != 0) result |= SUBMENU;
        int opacity = (int)Math.max(0, Math.min(255, (3500 - (now - interaction)) * 255 / 500));
        if (errorUntil > 0 && now >= errorUntil) { dirty = true; errorUntil = 0; }
        dirty |= alpha != opacity;
        alpha = opacity;
        if (shared || alpha > 0) result |= DISPLAY;
        boolean covered = painted && previousAlpha > 0;
        if (captionsChanged || shared && !painted || dirty && (alpha > 0 || shared && covered) && now - lastFrame >= 32) {
            Canvas canvas = surface.lockCanvas(null);
            try {
                canvas.drawColor(Color.TRANSPARENT, PorterDuff.Mode.CLEAR);
                canvas.scale((float)canvas.getWidth() / WIDTH, (float)canvas.getHeight() / (HEIGHT + (shared ? CAPTIONS : 0)));
                if (shared) {
                    canvas.drawBitmap(bitmap, null, new RectF(0, 0, WIDTH, CAPTIONS), null);
                    canvas.translate(0, CAPTIONS);
                }
                if (alpha > 0) draw(canvas, x, y, hit, position, duration, now);
            } finally { surface.unlockCanvasAndPost(canvas); }
            dirty = false; painted = true; previousAlpha = alpha; lastFrame = now;
        }
        return result;
    }

    @Override public void close() {
        if (captions != null) { captions.close(); captions = null; }
        if (bitmap != null) { bitmap.recycle(); bitmap = null; }
        packed = null;
    }
}
