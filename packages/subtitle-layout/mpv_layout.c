// SPDX-License-Identifier: GPL-3.0-or-later
#include <limits.h>
#include <math.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>
#include <ass/ass.h>

#include "common/common.h"
#include "common/msg.h"
#include "common/stats.h"
#include "options/options.h"
#include "sub/osd_state.h"
#include "sub/dec_sub.h"
#include "sub/mpv_layout.h"

struct boundary {
    int64_t time;
    int lines;
};

static int compare_boundary(const void *p, const void *q)
{
    const struct boundary *a = p, *b = q;
    if (a->time < b->time) return -1;
    if (a->time > b->time) return 1;
    // End events precede arrivals at the same time.
    return (a->lines > b->lines) - (a->lines < b->lines);
}

// Preserve an entire composed script when libass cannot expose the mapping
// from images back to events. In particular never separate drawing, border,
// karaoke, shadow and fill or split simultaneous signs and dialogue.
static int event_flags(const ASS_Track *track, const ASS_Event *ev)
{
    const char *text = ev->Text ? ev->Text : "";
    int flags = 0;
    if (ev->Style >= 0 && ev->Style < track->n_styles) {
        const ASS_Style *style = &track->styles[ev->Style];
        if (style->Alignment != 2 || style->Angle != 0) flags |= MM_ANCHOR;
        if (style->FontName && style->FontName[0] == '@') flags |= MM_VERTICAL;
    }
    if (ev->Effect && *ev->Effect) flags |= MM_ANCHOR;
    if (strstr(text, "\\fn@")) flags |= MM_VERTICAL;
    static const char *const tags[] = {
        "\\pos", "\\move", "\\org", "\\p", "\\clip", "\\iclip",
        "\\t(", "\\fr", "\\k", "\\K", "\\fad", "\\a1", "\\a3", "\\a5", "\\a6",
        "\\a7", "\\a9", "\\a10", "\\a11",
    };
    for (size_t i = 0; i < MP_ARRAY_SIZE(tags); i++)
        if (strstr(text, tags[i])) flags |= MM_ANCHOR;
    for (const char *p = text; (p = strstr(p, "\\an")); p += 3)
        if (p[3] != '2') flags |= MM_ANCHOR;
    return flags ? flags | MM_ANCHOR : MM_DIALOGUE;
}

// Find an actual event boundary. Never guess a lower third from the other
// language or replay an animation, an active transparent frame or a new cue.
int64_t mm_ass_previous(struct ass_track *track, int64_t ts, double speed)
{
    int64_t last = INT64_MIN;
    for (int i = 0; i < track->n_events; i++) {
        const ASS_Event *ev = &track->events[i];
        if (ev->Start > ts || ev->Duration <= 0) continue;
        if (ev->Start > INT64_MAX - ev->Duration || ev->Start + ev->Duration > ts)
            return ts;
        last = MPMAX(last, ev->Start + ev->Duration);
    }
    if (last == INT64_MIN || ((double)ts - last + 1) * speed > MM_GAP_MS)
        return ts;
    return last - 1;
}

static int line_count(const char *text)
{
    int lines = 1;
    for (const char *p = text; p && *p && lines < 256; p++)
        if (*p == '\n' || (*p == '\\' && (p[1] == 'N' || p[1] == 'n'))) lines++;
    return lines;
}

void mm_ass_describe(struct mm_ass_window *w, struct ass_track *track,
                     int64_t ts, struct sub_bitmaps *images)
{
    if (track != w->track || track->n_events != w->count || ts < w->from || ts >= w->until) {
        *w = (struct mm_ass_window){.track = track, .count = track->n_events,
                                    .from = ts, .until = INT64_MAX, .since = INT64_MIN};
        struct boundary *changes = NULL;
        int n = 0;
        uint32_t identity = 0;
        for (int i = 0; i < track->n_events; i++) {
            const ASS_Event *event = &track->events[i];
            int64_t start = event->Start;
            if (event->Duration <= 0) continue;
            int64_t end = start > INT64_MAX - event->Duration ?
                          INT64_MAX : start + event->Duration;
            if (end <= ts) {
                w->since = MPMAX(w->since, end);
                continue;
            }
            if (start > ts + MM_AHEAD_MS) {
                w->until = MPMIN(w->until, start - MM_AHEAD_MS);
                continue;
            }
            int flags = event_flags(track, event);
            int lines = line_count(event->Text);
            if (start <= ts) {
                w->since = MPMAX(w->since, start);
                identity = identity * 16777619u ^ (uint32_t)start ^ (uint32_t)event->ReadOrder;
                w->flags |= flags;
                w->until = MPMIN(w->until, end);
                w->lines += lines;
            } else {
                w->until = MPMIN(w->until, start);
            }
            if (flags & MM_DIALOGUE) {
                MP_TARRAY_APPEND(NULL, changes, n, ((struct boundary){start, lines}));
                MP_TARRAY_APPEND(NULL, changes, n, ((struct boundary){end, -lines}));
            }
        }
        w->id = (int)identity;
        if (w->flags & MM_ANCHOR) w->flags &= ~MM_DIALOGUE;
        if (n > 1) qsort(changes, n, sizeof(*changes), compare_boundary);
        int lines = 0;
        int64_t empty = ts;
        for (int i = 0; i < n; i++) {
            if (!lines && changes[i].time >= empty + MM_GAP_MS) break;
            lines += changes[i].lines;
            w->peak = MPMAX(w->peak, lines);
            if (!lines) empty = changes[i].time;
        }
        talloc_free(changes);
    }
    images->mm_cue = w->id;
    images->mm_flags = w->flags;
    images->mm_lines = w->lines;
    images->mm_peak = w->peak;
    if (w->since != INT64_MIN) images->mm_age_ms = (double)ts - w->since;
}

// Read only previously decoded, queued palette images. Querying the decoder at
// a later PTS would consume its queue and change what is shown on this frame.
int mm_bitmap_height(const struct sub_bitmap *parts, int count, int height)
{
    int top = height, bottom = 0;
    for (int i = 0; i < count; i++) {
        const struct sub_bitmap *b = &parts[i];
        for (int y = 0; y < b->h; y++) {
            const uint8_t *row = (uint8_t *)b->bitmap + (ptrdiff_t)y * b->stride;
            for (int x = 0; x < b->w; x++) {
                if (!row[x * 4 + 3]) continue;
                top = MPMIN(top, b->y + y);
                bottom = MPMAX(bottom, b->y + y + 1);
                break;
            }
        }
    }
    return top >= height / 2 && top < bottom ? bottom - top : 0;
}

struct mask {
    struct mm_rect *rects;
    int count, id, top, bottom;
    unsigned rows;
    bool valid, overflow;
};

struct mm_osd_layout {
    struct mm_layout layout;
    struct mm_scratch *scratch;
    struct mask masks[2];
    struct mm_cue previous[2];
    struct mm_position displayed[2];
    int width, height;
    unsigned rows;
    bool collision;
    uint64_t frames, solves, sampled, moved_bytes;
};

// Project a half-open interval onto the 30 equal-height comment lanes. A
// pixel straddling a boundary at non-integral display scales protects both.
static unsigned occupied_rows(int top, int bottom, int height)
{
    top = MPMAX(top, 0);
    bottom = MPMIN(bottom, height);
    if (bottom <= top) return 0;
    int first = top * 30 / height;
    int limit = (bottom * 30 + height - 1) / height;
    return (1u << limit) - (1u << first);
}

static bool visible(const struct sub_bitmap *b, const uint8_t *row, int x, bool a8)
{
    if (!a8) return row[4 * x + 3] != 0;
    unsigned opacity = 255 - (b->libass.color & 255);
    return row[x] * opacity >= 128;
}

// Map an A8 or premultiplied BGRA source span to half-open display pixels.
// Source bitmaps may have an atlas stride, cropping, transparent padding and
// an independent destination scale (PGS, VobSub). No video pixels are read.
static void sample_mask(struct mm_osd_layout *state, int k, struct sub_bitmaps *img,
                        int width, int height)
{
    struct mask *m = &state->masks[k];
    int *last = state->scratch->starts;
    for (int x = 0; x < width; x++) last[x] = -1;
    m->count = m->bottom = 0;
    m->rows = 0;
    m->top = height;
    m->id = img->change_id;
    m->overflow = false;
    m->valid = true;
    bool a8 = img->format == SUBBITMAP_LIBASS;
    for (int i = 0; i < img->num_parts; i++) {
        struct sub_bitmap *b = &img->parts[i];
        if (!b->bitmap || b->w <= 0 || b->h <= 0 || b->dw <= 0 || b->dh <= 0) continue;
        if (a8 && (b->libass.color & 255) == 255) continue;
        state->sampled += (uint64_t)b->w * b->h;
        for (int y = 0; y < b->h; y++) {
            int y0 = MPCLAMP(b->y + (int64_t)y * b->dh / b->h, 0, height);
            int y1 = MPCLAMP(b->y + ((int64_t)(y + 1) * b->dh + b->h - 1) / b->h, 0, height);
            if (y1 <= y0) continue;
            const uint8_t *row = (uint8_t *)b->bitmap + (ptrdiff_t)y * b->stride;
            int x = 0;
            bool mapped = false;
            while (x < b->w) {
                while (x < b->w && !visible(b, row, x, a8)) x++;
                int start = x;
                while (x < b->w && visible(b, row, x, a8)) x++;
                if (start == x) break;
                int x0 = MPCLAMP(b->x + (int64_t)start * b->dw / b->w, 0, width);
                int x1 = MPCLAMP(b->x + ((int64_t)x * b->dw + b->w - 1) / b->w, 0, width);
                if (x1 <= x0) continue;
                if (!mapped) {
                    m->rows |= occupied_rows(y0, y1, height);
                    mapped = true;
                }
                // Continue collecting exact occupied rows even if the mask
                // is too fragmented for the geometry solver.
                if (m->overflow) break;
                m->top = MPMIN(m->top, y0);
                m->bottom = MPMAX(m->bottom, y1);
                struct mm_rect *r = last[x0] < 0 ? NULL : &m->rects[last[x0]];
                if (r && r->x1 == x1 && r->y0 <= y0 && r->y1 >= y0) {
                    r->y1 = MPMAX(r->y1, y1);
                    continue;
                }
                if (m->count == MM_MAX_RECTS) {
                    m->overflow = true;
                    break;
                }
                last[x0] = m->count;
                MP_TARRAY_APPEND(state, m->rects, m->count, ((struct mm_rect){x0, y0, x1, y1}));
            }
        }
    }
}

// sub_bitmaps_copy gives this render its own descriptors. Move those only.
// libass requires clipped output even when transparent padding leaves the
// screen, so trim both the bitmap pointer and the matching atlas coordinates.
static void translate(struct sub_bitmaps *img, struct mm_position delta, int w, int h)
{
    if (!delta.x && !delta.y) return;
    img->mm_translated = true;
    int count = 0;
    for (int i = 0; i < img->num_parts; i++) {
        struct sub_bitmap b = img->parts[i];
        b.x += delta.x;
        b.y += delta.y;
        if (img->format == SUBBITMAP_LIBASS) {
            int dx = MPMAX(-b.x, 0), dy = MPMAX(-b.y, 0);
            b.dw = b.w = MPMIN(b.w, w - b.x) - dx;
            b.dh = b.h = MPMIN(b.h, h - b.y) - dy;
            if (b.w <= 0 || b.h <= 0) continue;
            b.x += dx;
            b.y += dy;
            b.src_x += dx;
            b.src_y += dy;
            b.bitmap = (uint8_t *)b.bitmap + (ptrdiff_t)dy * b.stride + dx;
        }
        img->parts[count++] = b;
    }
    img->num_parts = count;
}

bool mm_layout_pair_locked(struct osd_state *osd)
{
    struct dec_sub *primary = osd->objs[OSDTYPE_SUB]->sub;
    struct dec_sub *secondary = osd->objs[OSDTYPE_SUB2]->sub;
    return primary && secondary && sub_is_primary_visible(primary) &&
           sub_is_secondary_visible(secondary);
}

void mm_layout_clear_locked(struct osd_state *osd)
{
    struct mm_osd_layout *state = osd->subtitle_layout;
    if (!state) return;
    MP_VERBOSE(osd, "Subtitle layout: frames=%llu solves=%llu source_pixels=%llu descriptor_bytes=%llu\n",
               (unsigned long long)state->frames, (unsigned long long)state->solves,
               (unsigned long long)state->sampled, (unsigned long long)state->moved_bytes);
    for (int k = 0; k < 2; k++) osd->objs[OSDTYPE_SUB + k]->vo_change_id++;
    talloc_free(state);
    osd->subtitle_layout = NULL;
}

void osd_reset_subtitle_layout(struct osd_state *osd)
{
    if (!osd) return;
    mp_mutex_lock(&osd->lock);
    mm_layout_clear_locked(osd);
    mp_mutex_unlock(&osd->lock);
}

bool osd_subtitle_bar(struct osd_state *osd)
{
    if (!osd) return false;
    mp_mutex_lock(&osd->lock);
    bool active = osd->opts->sub_layout == MM_BAR && mm_layout_pair_locked(osd);
    mp_mutex_unlock(&osd->lock);
    return active;
}

bool osd_subtitle_collision(struct osd_state *osd)
{
    if (!osd) return false;
    mp_mutex_lock(&osd->lock);
    bool status = osd->subtitle_layout && osd->subtitle_layout->collision &&
                  mm_layout_pair_locked(osd);
    mp_mutex_unlock(&osd->lock);
    return status;
}

int osd_subtitle_rows(struct osd_state *osd)
{
    if (!osd) return 0;
    mp_mutex_lock(&osd->lock);
    int rows = osd->subtitle_layout && mm_layout_pair_locked(osd)
        ? (int)osd->subtitle_layout->rows : 0;
    mp_mutex_unlock(&osd->lock);
    return rows;
}

static bool cue_changed(const struct mm_cue *a, const struct mm_cue *b)
{
    return a->count != b->count || a->id != b->id || a->flags != b->flags ||
           a->margin != b->margin || a->reserve != b->reserve;
}

void mm_layout_render_locked(struct osd_state *osd, struct sub_bitmap_list *list,
                             double pts, int draw_flags, struct sub_bitmaps *previous[2])
{
    struct mp_osd_render_opts *opts = osd->opts;
    list->subtitle_bar = opts->sub_layout == MM_BAR;
    bool capture = draw_flags & OSD_DRAW_CAPTURE;
    struct mm_osd_layout *state = osd->subtitle_layout;
    if (capture || !state) {
        struct mm_osd_layout *fresh = talloc_zero(capture ? (void *)list : (void *)osd,
                                                 struct mm_osd_layout);
        if (state) fresh->layout = state->layout;
        fresh->scratch = state ? state->scratch : talloc(fresh, struct mm_scratch);
        state = fresh;
        if (!capture) osd->subtitle_layout = state;
    }
    state->frames++;
    int width = list->w, height = list->h;
    if (width <= 0 || height <= 0 || width > MM_MAX_DIM || height > MM_MAX_DIM) {
        state->collision = true;
        state->rows = 0;
        state->layout.valid = false;
        return;
    }
    struct sub_bitmaps *images[2] = {0};
    for (int i = 0; i < list->num_items; i++) {
        struct sub_bitmaps *item = list->items[i];
        int slot = item->render_index - OSDTYPE_SUB;
        if (slot >= 0 && slot < 2) images[slot] = item;
    }
    struct mm_layout *layout = &state->layout;
    int64_t time = pts != MP_NOPTS_VALUE && isfinite(pts)
        ? llrint(MPCLAMP(pts * 1000.0, INT32_MIN, INT32_MAX)) : layout->screen.pts_ms;
    struct mm_screen view = {width, height, 0, 0, width, height, time, opts->sub_layout, 0};
    // An unplaceable mask is still a valid sample at this resolution.
    bool resized = width != state->width || height != state->height;
    state->width = width;
    state->height = height;
    bool dirty = capture || resized || !layout->valid || view.mode != layout->screen.mode ||
                 time < layout->screen.pts_ms || time - layout->screen.pts_ms > MM_AHEAD_MS;
    struct mm_cue cues[2] = {0};
    bool overflow = false;
    for (int k = 0; k < 2; k++) {
        struct mask *m = &state->masks[k];
        struct sub_bitmaps *img = images[k];
        struct mm_cue *c = &cues[k];
        // The surviving group must have been on screen with this exact
        // coverage when the missing one ended. Time here is already scaled
        // back to the common video clock by each subtitle decoder.
        bool prime = !img && previous[k] && images[1 - k] &&
                     previous[k]->mm_history_ms <= images[1 - k]->mm_age_ms &&
                     previous[k]->mm_history_ms <= MM_GAP_MS;
        if (prime) img = previous[k];
        if (img) {
            if (prime || !m->valid || resized || m->id != img->change_id) {
                if (!capture) stats_time_start(osd->stats, "layout-sampling");
                sample_mask(state, k, img, width, height);
                if (!capture) {
                    stats_time_end(osd->stats, "layout-sampling");
                    stats_event(osd->stats, "layout-masks");
                }
                dirty = true;
            }
            overflow |= m->overflow && !prime;
            c->rects = m->rects;
            c->count = m->overflow ? 0 : m->count;
            c->id = img->mm_cue;
            c->flags = img->mm_flags;
            c->reserve = img->mm_reserve;
            if (!c->flags) c->flags = m->top < height / 2 ? MM_ANCHOR : MM_DIALOGUE;
            if (prime) {
                c->flags |= MM_HISTORY;
                m->valid = false;
            }
            if (img->mm_lines > 0 && img->mm_peak > img->mm_lines && m->count) {
                int64_t projected = (int64_t)(m->bottom - m->top) * img->mm_peak;
                c->reserve = MPMIN(height, (projected + img->mm_lines - 1) / img->mm_lines);
            }
        } else {
            m->valid = false;
        }
        c->margin = opts->sub_layout_margin[k];
        if (opts->sub_layout_lock[k]) c->flags |= MM_LOCK;
        dirty |= cue_changed(c, &state->previous[k]);
        state->previous[k] = *c;
    }

    if (overflow) {
        // Never solve against an incomplete mask or hide pixels to fit it.
        state->collision = true;
        *layout = (struct mm_layout){0};
    } else if (dirty) {
        state->solves++;
        if (!capture) stats_time_start(osd->stats, "layout-placement");
        state->collision = mm_solve(layout, state->scratch, &view, cues);
        if (!capture) {
            stats_time_end(osd->stats, "layout-placement");
            stats_event(osd->stats, "layout-solves");
            MP_DBG(osd, "Subtitle layout at %.6f: %dx%d mode=%d masks=%d/%d "
                   "visible=%d offsets=%d,%d/%d,%d collision=%d\n",
                   pts, width, height, view.mode, cues[0].count, cues[1].count,
                   layout->visible, layout->delta[0].x, layout->delta[0].y,
                   layout->delta[1].x, layout->delta[1].y, state->collision);
        }
    } else {
        layout->screen.pts_ms = time;
        for (int k = 0; k < 2; k++)
            if (layout->visible & (1 << k)) layout->last_shown[k] = time;
    }

    if (dirty) state->rows = 0;
    for (int k = 0; k < 2; k++) {
        struct sub_bitmaps *img = images[k];
        struct mm_position old = state->displayed[k];
        struct mm_position delta = (layout->visible & (1 << k)) ?
                                   layout->delta[k] : (struct mm_position){0};
        if (dirty && img) {
            // Never reserve a lane for a hidden history witness. Cache this
            // union with the frame, so polling doesn't rescan the atlas.
            const struct mask *m = &state->masks[k];
            if (!delta.y) {
                state->rows |= m->rows;
            } else {
                for (int i = 0; i < m->count; i++)
                    state->rows |= occupied_rows(m->rects[i].y0 + delta.y,
                                                 m->rects[i].y1 + delta.y, height);
            }
        }
        if (capture || old.x != delta.x || old.y != delta.y) {
            // Software compositors cache the entire list, GPU textures cache
            // individual items. Invalidate both even on a paused redraw.
            int id = ++osd->objs[OSDTYPE_SUB + k]->vo_change_id;
            list->change_id++;
            if (img) img->change_id = state->masks[k].id = id;
            state->displayed[k] = delta;
            if (capture) osd->objs[OSDTYPE_SUB + k]->vo_change_id++;
        }
        if (img && (delta.x || delta.y)) {
            state->moved_bytes += img->num_parts * sizeof(*img->parts);
            translate(img, delta, width, height);
        }
    }
    if (!capture) {
        stats_value(osd->stats, "layout-source-pixels", state->sampled);
        stats_size_value(osd->stats, "layout-descriptor-bytes", state->moved_bytes);
    }
}
