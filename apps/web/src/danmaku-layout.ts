import type { CommentLayout, commentMaskMode } from '@mediamanager/app-state/danmaku';
import type { DanmakuComment } from '@mediamanager/plugin-sdk';
import { assignCommentRows } from '@mediamanager/app-state/subtitle-rows';

// Keep ordinary dialogue near the rail and give bursts most of the height.
// The 95th percentile keeps one exceptional moment from flattening the rest.
export function commentDensity(comments: readonly DanmakuComment[], duration: number, offset: number) {
  if (!Number.isFinite(duration) || duration <= 0) return;
  const count = Math.min(240, Math.max(48, Math.ceil(duration * 1.5)));
  const bins = new Float64Array(count);
  for (const comment of comments) {
    const time = comment.timeSeconds + offset;
    if (!(time >= 0 && time < duration)) continue;
    const index = Math.floor(time / duration * count);
    bins[index] = bins[index]! + 1;
  }
  const values = bins.map((n, i) => ((bins[i - 1] ?? 0) + 2 * n + (bins[i + 1] ?? 0)) / 4);
  const sorted = values.slice().sort();
  if (!sorted[count - 1]) return;
  const baseline = Math.max(1, sorted[Math.floor(count / 2)]!);
  const spread = Math.max(Math.sqrt(baseline), sorted[Math.floor(count * .95)]! - baseline);
  return values.map(value => {
    const ordinary = .18 * Math.min(1, value / baseline);
    const excess = Math.max(0, value - baseline) / spread;
    return ordinary + .8 * (1 - Math.exp(-excess));
  });
}

export interface PlacedComment {
  comment: DanmakuComment;
  width: number;
  y: number;
  start: number;
  end: number;
}

// Measure in CSS pixels. A portrait player should not size text to its long edge.
export function danmakuFont(width: number, height: number, layout?: CommentLayout) {
  const size = Math.max(16, Math.min(width, height) * 32 / 1080);
  return Math.round(size * (layout?.fontScale ?? 1));
}

// Raster density only affects sharpness. Bound very large canvases while retaining native phone density.
export function commentRasterScale(width: number, height: number, ratio: number) {
  return Math.min(ratio || 1, 4096 / Math.max(1, width, height));
}

function sortedCues(comments: readonly DanmakuComment[]) {
  return comments.filter(cue => cue.text && Number.isFinite(cue.timeSeconds) && cue.timeSeconds >= 0)
    .sort((a, b) => a.timeSeconds - b.timeSeconds);
}

function createLanes(width: number, height: number, measure: (text: string) => number, layout?: CommentLayout) {
  const font = danmakuFont(width, height, layout);
  const lineHeight = font + Math.max(8, Math.round(font / 4));
  const lanes = Array.from({ length: Math.max(1, Math.floor(height * (layout?.area ?? 100) / 100 / lineHeight)) }, () => ({ free: -Infinity, scrollAfter: -Infinity }));
  const speed = Math.max(1, width * (layout?.speed ?? 1) / 6);
  function place(comment: DanmakuComment, start: number, rows = lanes) {
    const scroll = !comment.mode || comment.mode === 'scroll';
    const bottom = comment.mode === 'bottom';
    for (let i = 0; i < rows.length; i++) {
      const index = bottom ? rows.length - i - 1 : i;
      const lane = rows[index]!;
      if (start < (scroll ? lane.scrollAfter : lane.free)) continue;
      const textWidth = Math.min(width, Math.ceil(measure(comment.text)) + 6);
      const age = scroll ? (width + textWidth) / speed : 4;
      const end = start + age;
      lane.free = Math.max(end, lane.free);
      // Scrolling comments share a constant velocity. The next one may enter once this tail has cleared the edge.
      lane.scrollAfter = scroll ? start + (textWidth + 10) / speed : end;
      return { comment, width: textWidth, y: index * lineHeight, start, end };
    }
  }
  return { place, rows: lanes, speed, lineHeight, maxAge: Math.max(4, 2 * width / speed) };
}

export function isFixedComment(comment: DanmakuComment) {
  return comment.mode === 'top' || comment.mode === 'bottom';
}

function position(cue: PlacedComment, width: number, speed: number, now: number) {
  const fixed = isFixedComment(cue.comment);
  return { cue, x: fixed ? (width - cue.width) / 2 : width - (now - cue.start) * speed };
}

export function layoutDanmaku(comments: readonly DanmakuComment[], width: number, height: number, measure: (text: string) => number, layout?: CommentLayout) {
  const { place, lineHeight, speed, maxAge } = createLanes(width, height, measure, layout);
  const placed = sortedCues(comments).flatMap(comment => place(comment, comment.timeSeconds) ?? []);
  return { placed, width, lineHeight, speed, maxAge };
}

export function visibleDanmaku(layout: ReturnType<typeof layoutDanmaku>, time: number) {
  const { placed, width, speed, maxAge } = layout;
  let first = 0, last = placed.length;
  while (first < last) {
    const mid = first + Math.floor((last - first) / 2);
    if (placed[mid]!.comment.timeSeconds < time - maxAge) first = mid + 1;
    else last = mid;
  }
  const active = [];
  for (let i = first; i < placed.length; i++) {
    const cue = placed[i]!;
    const elapsed = time - cue.comment.timeSeconds;
    if (elapsed < 0) break;
    if (time >= cue.end) continue;
    active.push(position(cue, width, speed, time));
  }
  return active;
}

export type CommentFrame = { time: number; motion: number; epoch: number; subtitleRows?: number };
export type CommentClock = { time: number; rate: number; paused: boolean; maskMode?: ReturnType<typeof commentMaskMode>; subtitleRows?: number };

// Decoder timestamps schedule arrivals. Interpolate in media seconds at display
// cadence so a rate change also affects the comments already crossing the screen.
export function commentClock() {
  let lastTime = NaN, lastTick = NaN, lastAdvance = -Infinity, lastOffset = NaN;
  let motion = 0, epoch = 0, running = false;
  return ({ time, paused, rate, subtitleRows }: CommentClock, offset: number, now: number): CommentFrame => {
    const dt = (now - lastTick) / 1000;
    const jump = time - lastTime;
    if (offset !== lastOffset || dt > .5 || dt < 0 || paused && !running && jump !== 0 || jump < -.05 || jump > dt * rate + .18) {
      epoch++;
      motion = time;
      lastAdvance = now;
    } else if (!paused && running) {
      // Re-anchor on recovery instead of carrying a stalled decoder's error forward.
      if (jump > 0 && now - lastAdvance > 100) motion = time;
      else if (jump > 0 || now - lastAdvance <= 100) motion += dt * rate;
      if (jump > 0) lastAdvance = now;
    } else lastAdvance = now;
    lastTime = time;
    lastOffset = offset;
    lastTick = now;
    running = !paused;
    return { time: time - offset, motion: motion - offset, epoch, ...(subtitleRows && { subtitleRows }) };
  };
}

// Reserve lanes in media seconds. The renderer and native lookahead share the
// same cue times at every rate, including across a mid-comment rate change.
export function commentTimeline(comments: readonly DanmakuComment[], width: number, height: number,
  measure: (text: string) => number, layout?: CommentLayout) {
  const sorted = sortedCues(comments);
  let lanes = createLanes(width, height, measure, layout), epoch = -1;
  let index = 0, active: PlacedComment[] = [];
  const assigned = new Map<number, number>();
  const shifted = new WeakMap<PlacedComment, PlacedComment>();
  // Keep the original scheduler intact. Relocate a whole scrolling lane so
  // tails, speed changes, prediction and the native compositor stay in sync.
  function protect(cues: PlacedComment[], blocked: number, predict = false) {
    if (!blocked) { assigned.clear(); return cues; }
    const positions = predict ? new Map(assigned) : assigned;
    const origins = new Set(cues.map(cue => cue.y / lanes.lineHeight));
    assignCommentRows(origins, positions, blocked, height, 0, lanes.lineHeight, lanes.lineHeight, lanes.rows.length);
    const visible: PlacedComment[] = [];
    for (const cue of cues) {
      const y = positions.get(cue.y / lanes.lineHeight);
      if (y === undefined) continue;
      if (y === cue.y) { visible.push(cue); continue; }
      let copy = shifted.get(cue);
      if (copy?.y !== y) { copy = { ...cue, y }; shifted.set(cue, copy); }
      visible.push(copy);
    }
    return visible;
  }
  function advance({ time, motion, epoch: nextEpoch }: CommentFrame) {
    if (epoch !== nextEpoch) {
      epoch = nextEpoch;
      assigned.clear();
      lanes = createLanes(width, height, measure, layout);
      active = [];
      const oldest = time - lanes.maxAge;
      let lo = 0, hi = sorted.length;
      while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if (sorted[mid]!.timeSeconds < oldest) lo = mid + 1;
        else hi = mid;
      }
      index = lo;
    }
    while (index < sorted.length && sorted[index]!.timeSeconds <= time) {
      const comment = sorted[index++]!;
      const cue = lanes.place(comment, comment.timeSeconds);
      if (cue) active.push(cue);
    }
    active = active.filter(cue => motion < cue.end);
  }
  return {
    lineHeight: lanes.lineHeight, speed: lanes.speed,
    visible(frame: CommentFrame) {
      advance(frame);
      return protect(active, frame.subtitleRows ?? 0).map(cue => position(cue, width, lanes.speed, frame.motion));
    },
    // Predict on a copy so looking ahead never consumes a lane on the current frame.
    window(frame: CommentFrame, ahead: number) {
      advance(frame);
      protect(active, frame.subtitleRows ?? 0);
      const rows = lanes.rows.map(lane => ({ ...lane })), cues = active.slice();
      for (let i = index; i < sorted.length; i++) {
        const comment = sorted[i]!;
        if (comment.timeSeconds >= frame.time + ahead) break;
        const cue = lanes.place(comment, comment.timeSeconds, rows);
        if (cue) cues.push(cue);
      }
      return protect(cues, frame.subtitleRows ?? 0, true);
    },
  };
}
