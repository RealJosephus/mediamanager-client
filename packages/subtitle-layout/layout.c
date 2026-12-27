// SPDX-License-Identifier: GPL-3.0-or-later
#include "layout.h"

static int min_i(int a, int b) { return a < b ? a : b; }
static int max_i(int a, int b) { return a > b ? a : b; }
static int clip(int v, int lo, int hi) { return min_i(max_i(v, lo), hi); }
static int distance(int v) { return v < 0 ? -v : v; }

struct axis {
    int length, breadth, start, end, horizontal;
};
struct limits {
    struct mm_rect bounds;
    int lo, hi, target, weight, penalty;
};

// The same sweep applies to vertical text after swapping the axes. Manual
// margins always refer to the vertical axis of the screen.
static struct mm_rect read_rect(const struct mm_cue *cue, int i,
                                struct axis axis, int margin)
{
    struct mm_rect r = cue->rects[i];
    if (axis.horizontal)
        r = (struct mm_rect){r.y0, r.x0, r.y1, r.x1};
    r.x0 = clip(r.x0, 0, axis.breadth) + margin;
    r.x1 = clip(r.x1, 0, axis.breadth) + margin;
    r.y0 = clip(r.y0, 0, axis.length);
    r.y1 = clip(r.y1, 0, axis.length);
    return r;
}

static struct mm_rect extent(const struct mm_cue *cue, struct axis axis)
{
    struct mm_rect box = {axis.breadth, axis.length, 0, 0};
    for (int i = 0; i < cue->count; i++) {
        struct mm_rect r = read_rect(cue, i, axis, 0);
        if (r.x1 <= r.x0 || r.y1 <= r.y0) continue;
        box.x0 = min_i(box.x0, r.x0);
        box.y0 = min_i(box.y0, r.y0);
        box.x1 = max_i(box.x1, r.x1);
        box.y1 = max_i(box.y1, r.y1);
    }
    return box;
}

static int overlaps(struct mm_rect a, struct mm_rect b, int d)
{
    return a.x0 < b.x1 && b.x0 < a.x1 && a.y0 < b.y1 + d && b.y0 + d < a.y1;
}

// Mark the open forbidden interval for the secondary translation relative to
// the primary. Adjacent edges with exactly the requested gap remain legal.
static void exclude(struct mm_scratch *s, int length, struct mm_rect a,
                    struct mm_rect b, int gap)
{
    int origin = length * 2;
    int first = max_i(0, origin + a.y0 - gap - b.y1 + 1);
    int end = min_i(origin * 2 + 1, origin + a.y1 + gap - b.y0);
    if (end > first) {
        s->blocked[first]++;
        s->blocked[end]--;
    }
}

// Bucket by the leading edge and compare only against spans from the other
// track which still share a column. A hole in a bitmap never blocks a move.
static int sweep(struct mm_scratch *s, const struct mm_cue cues[2], struct axis axis,
                 int gap, int d, const struct mm_position delta[2])
{
    int active[2] = {-1, -1}, hit = 0;
    int shift[2] = {axis.horizontal ? delta[0].y : 0, axis.horizontal ? delta[1].y : 0};
    for (int x = 0; x < axis.breadth; x++) s->starts[x] = -1;
    for (int k = 0; k < 2; k++) {
        for (int i = 0; i < cues[k].count; i++) {
            struct mm_rect r = read_rect(&cues[k], i, axis, shift[k]);
            if (r.x0 < 0 || r.x0 >= axis.breadth || r.x0 >= r.x1 || r.y0 >= r.y1) continue;
            int n = i * 2 + k;
            s->next[n] = s->starts[r.x0];
            s->starts[r.x0] = n;
        }
    }
    for (int x = 0; x < axis.breadth; x++) {
        for (int n = s->starts[x]; n >= 0;) {
            int k = n & 1, other = 1 - k;
            struct mm_rect r = read_rect(&cues[k], n / 2, axis, shift[k]);
            int *p = &active[other];
            while (*p >= 0) {
                int i = *p;
                struct mm_rect q = read_rect(&cues[other], i / 2, axis, shift[other]);
                if (q.x1 <= x) {
                    *p = s->next[i];
                    continue;
                }
                struct mm_rect a = k ? q : r, b = k ? r : q;
                hit |= overlaps(a, b, d);
                exclude(s, axis.length, a, b, gap);
                p = &s->next[i];
            }
            int next = s->next[n];
            s->next[n] = active[k];
            active[k] = n;
            n = next;
        }
    }
    return hit;
}

static int same_settings(const struct mm_layout *l, const struct mm_screen *v,
                         const struct mm_cue cues[2])
{
    const struct mm_screen *p = &l->screen;
    if (!l->valid || p->width != v->width || p->height != v->height ||
        p->left != v->left || p->top != v->top || p->right != v->right ||
        p->bottom != v->bottom || p->mode != v->mode || p->gap != v->gap ||
        v->pts_ms < p->pts_ms) return 0;
    int survivor = 0;
    for (int k = 0; k < 2; k++) {
        if (cues[k].margin != l->margin[k] || ((cues[k].flags ^ l->flags[k]) & MM_LOCK))
            return 0;
        if ((l->visible & (1 << k)) && cues[k].count && cues[k].id == l->cue[k] &&
            !(cues[k].flags & MM_HISTORY)) survivor = 1;
    }
    // A renderer may skip every overlay pass until the next cue boundary.
    // A long sentence is not a timeline discontinuity. Explicit seeks reset
    // the layout independently, even within a single sentence.
    if (!survivor && v->pts_ms - p->pts_ms > MM_AHEAD_MS) return 0;
    return l->visible || v->pts_ms - l->empty_since < MM_GAP_MS;
}

static int target_for(const struct mm_screen *v, struct axis axis, int k, int flags,
                      struct mm_rect b, int margin, int gap)
{
    if (flags & MM_LOCK) return margin;
    if (v->mode == MM_SPLIT)
        return margin + (k ? axis.start + gap - b.y0 : axis.end - gap - b.y1);
    if (v->mode == MM_BAR) {
        int band = (axis.end - axis.start) / 4;
        int center = axis.end - (k ? 3 : 1) * band / 4;
        return margin + center - (b.y0 + b.y1) / 2;
    }
    return margin;
}

// For a fixed relative displacement the feasible primary positions form a
// single interval. The weighted L1 minimum is at a clamped preferred position.
// Try both ends of a tie so an active cue or authored sign stays stationary.
static int choose(const struct mm_scratch *s, int length, struct limits v[2], int out[2])
{
    int64_t conflicts = 0, best = INT64_MAX;
    for (int d = -2 * length; d <= 2 * length; d++) {
        conflicts += s->blocked[2 * length + d];
        if (conflicts) continue;
        int lo = max_i(v[0].lo, v[1].lo - d), hi = min_i(v[0].hi, v[1].hi - d);
        if (lo > hi) continue;
        for (int k = 0; k < 2; k++) {
            int a = clip(v[k].target - (k ? d : 0), lo, hi), b = a + d;
            int da = distance(a - v[0].target), db = distance(b - v[1].target);
            int64_t cost = (int64_t)da * v[0].weight + (int64_t)db * v[1].weight;
            if (da) cost += v[0].penalty;
            if (db) cost += v[1].penalty;
            if (v[1].bounds.y1 + b > v[0].bounds.y1 + a)
                cost += length;
            if (cost < best) {
                best = cost;
                out[0] = a;
                out[1] = b;
            }
        }
    }
    return best != INT64_MAX;
}

int mm_solve(struct mm_layout *l, struct mm_scratch *s,
             const struct mm_screen *v, const struct mm_cue cues[2])
{
    if (v->width < 1 || v->height < 1 || v->width > MM_MAX_DIM || v->height > MM_MAX_DIM ||
        v->left < 0 || v->top < 0 || v->right > v->width || v->bottom > v->height ||
        v->right <= v->left || v->bottom <= v->top || v->mode < MM_AUTO || v->mode > MM_BAR ||
        cues[0].count < 0 || cues[0].count > MM_MAX_RECTS ||
        cues[1].count < 0 || cues[1].count > MM_MAX_RECTS) {
        *l = (struct mm_layout){0};
        return 1;
    }
    if (!same_settings(l, v, cues)) *l = (struct mm_layout){0};
    int history = ((cues[0].flags & MM_HISTORY) ? 1 : 0) |
                  ((cues[1].flags & MM_HISTORY) ? 2 : 0);
    int both = cues[0].flags & cues[1].flags, either = cues[0].flags | cues[1].flags;
    int prime = history && history != 3 && !l->valid && v->mode == MM_AUTO &&
                (both & MM_DIALOGUE) && !(either & (MM_ANCHOR | MM_VERTICAL)) &&
                cues[0].count > 0 && cues[1].count > 0;
    int horizontal = v->mode == MM_AUTO && (either & MM_VERTICAL);
    for (int k = 0; k < 2; k++) {
        if ((l->visible & (1 << k)) && cues[k].count && cues[k].id == l->cue[k] &&
            l->delta[k].x && !(cues[k].flags & MM_HISTORY)) horizontal = 1;
    }
    struct axis axis = horizontal ? (struct axis){v->width, v->height, v->left, v->right, 1}
                                  : (struct axis){v->height, v->width, v->top, v->bottom, 0};
    int gap = v->gap > 0 ? min_i(v->gap, axis.length) : max_i(1, (axis.length * 13 + 500) / 1000);
    struct limits p[2] = {0};
    int visible = 0, collision = 0, move[2] = {0};
    for (int k = 0; k < 2; k++) {
        const struct mm_cue *c = &cues[k];
        if ((c->flags & MM_HISTORY) && !prime) continue;
        struct mm_rect b = extent(c, axis);
        if (b.y1 <= b.y0) continue;
        visible |= 1 << k;
        int raw = -clip(c->margin, -90, 90) * v->height;
        int margin = (raw + (raw < 0 ? -50 : 50)) / 100;
        int same = l->valid && c->id == l->cue[k] && (l->visible & (1 << k));
        int carry = same || (l->valid && (l->flags[k] & c->flags & MM_DIALOGUE) &&
                             v->pts_ms - l->last_shown[k] <= MM_AHEAD_MS);
        int last = horizontal ? l->delta[k].x : l->delta[k].y;
        if (horizontal) {
            int top = v->top - b.x0, bottom = v->bottom - b.x1;
            if (top > bottom) {
                top = -b.x0;
                bottom = v->height - b.x1;
                collision = 1;
            }
            l->delta[k].y = clip(margin, top, bottom);
            b.x0 += l->delta[k].y;
            b.x1 += l->delta[k].y;
            margin = 0;
        } else {
            l->delta[k].x = 0;
        }
        int lo = axis.start - b.y0, hi = axis.end - b.y1;
        if (lo > hi) {
            // An oversized graphic can use the unused safe margins, never
            // discard its visible edges just to force the pair to fit.
            lo = -b.y0;
            hi = axis.length - b.y1;
            collision = 1;
        }
        int target = target_for(v, axis, k, c->flags, b, margin, gap);
        if (carry && v->mode == MM_AUTO && !(c->flags & MM_LOCK)) target = last;
        target = clip(target, lo, hi);
        if ((c->flags & MM_LOCK) || v->mode == MM_ORIGINAL) lo = hi = target;
        int penalty = c->flags & MM_ANCHOR ? 256 : same ? 64 : k ? 1 : 4;
        p[k] = (struct limits){b, lo, hi, target, k ? 2 : 3, penalty * axis.length};
        move[k] = target;
        l->cue[k] = c->id;
        int height = max_i(b.y1 - b.y0, clip(c->reserve, 0, axis.length));
        if (height >= l->peak[k] || v->pts_ms - l->peak_pts[k] >= MM_AHEAD_MS) {
            l->peak[k] = height;
            l->peak_pts[k] = v->pts_ms;
        }
    }
    if (visible == 3 && overlaps(p[0].bounds, p[1].bounds, move[1] - move[0])) {
        int d = move[1] - move[0], found = 0;
        for (int pass = 0; pass < 2 && !found; pass++) {
            for (int i = 0; i < 4 * axis.length + 2; i++) s->blocked[i] = 0;
            if (!sweep(s, cues, axis, pass ? 0 : gap, d, l->delta)) {
                found = 1;
                break;
            }
            if (v->mode == MM_ORIGINAL) break;
            if (!pass && v->mode == MM_AUTO && (cues[0].flags & cues[1].flags & MM_DIALOGUE)) {
                struct mm_rect a = p[0].bounds, b = p[1].bounds;
                int top = a.y0;
                a.y0 = max_i(0, a.y1 - l->peak[0]);
                b.y0 = max_i(0, b.y1 - l->peak[1]);
                if (a.y0 < top || b.y0 < p[1].bounds.y0) {
                    exclude(s, axis.length, a, b, gap);
                    found = choose(s, axis.length, p, move);
                    if (found) break;
                    // If the entire lookahead cannot fit, keep the current
                    // cue readable and solve again at the next boundary.
                    for (int i = 0; i < 4 * axis.length + 2; i++) s->blocked[i] = 0;
                    sweep(s, cues, axis, gap, d, l->delta);
                }
            }
            found = choose(s, axis.length, p, move);
        }
        if (!found) collision = 1;
    }
    // Store any offsets chosen together at the earlier timestamp. An
    // unresolved overlap in the past is not a collision on the current frame.
    if (prime) collision = 0;
    if (!(visible & ~history) && (l->visible || !l->valid)) l->empty_since = v->pts_ms;
    for (int k = 0; k < 2; k++) {
        if (visible & (1 << k)) {
            if (horizontal) l->delta[k].x = move[k];
            else l->delta[k].y = move[k];
            l->flags[k] = cues[k].flags & ~MM_HISTORY;
            l->last_shown[k] = v->pts_ms;
        } else {
            l->flags[k] = (l->flags[k] & ~MM_LOCK) | (cues[k].flags & MM_LOCK);
        }
        l->margin[k] = cues[k].margin;
    }
    l->visible = visible & ~history;
    l->valid = 1;
    l->screen = *v;
    return collision;
}
