import type { CommentLayout, commentMaskMode } from '@mediamanager/app-state/danmaku';
import type { DanmakuComment } from '@mediamanager/plugin-sdk';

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

export function danmakuFont(height: number, layout?: CommentLayout) {
  return Math.round(Math.max(16, Math.min(32, Math.round(height / 18))) * (layout?.fontScale ?? 1));
}

function sortedCues(comments: readonly DanmakuComment[]) {
  return comments.filter(cue => cue.text && Number.isFinite(cue.timeSeconds) && cue.timeSeconds >= 0)
    .sort((a, b) => a.timeSeconds - b.timeSeconds);
}

function createLanes(width: number, height: number, measure: (text: string) => number, layout?: CommentLayout) {
  const lineHeight = danmakuFont(height, layout) + 8;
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

export type CommentFrame = { time: number; motion: number; rate: number; epoch: number };
export type CommentClock = { time: number; rate: number; paused: boolean; maskMode?: ReturnType<typeof commentMaskMode> };

// Quantized decoder timestamps schedule arrivals. A separate display clock moves
// existing comments, even on refreshes between two decoded video/audio frames.
export function commentClock() {
  let lastTime = NaN, lastTick = NaN, lastAdvance = -Infinity, lastOffset = NaN;
  let motion = 0, epoch = 0, running = false;
  return ({ time, paused, rate }: CommentClock, offset: number, now: number): CommentFrame => {
    const dt = (now - lastTick) / 1000;
    const jump = time - lastTime;
    if (offset !== lastOffset || dt > .5 || dt < 0 || paused && !running && jump !== 0 || jump < -.05 || jump > dt * rate + .18) {
      epoch++;
      motion = 0;
      lastAdvance = now;
    } else if (!paused && running) {
      if (jump > 0) lastAdvance = now;
      // Stop interpolating if the decoder has stalled or is waiting for data.
      if (now - lastAdvance <= 100) motion += dt;
    } else lastAdvance = now;
    lastTime = time;
    lastOffset = offset;
    lastTick = now;
    running = !paused;
    return { time: time - offset, motion, rate, epoch };
  };
}

// Reserve lanes in screen seconds, so faster playback never pushes two
// comments into the same space or changes the speed of text already visible.
export function commentTimeline(comments: readonly DanmakuComment[], width: number, height: number,
  measure: (text: string) => number, layout?: CommentLayout) {
  const sorted = sortedCues(comments);
  let lanes = createLanes(width, height, measure, layout), epoch = -1;
  let index = 0, active: PlacedComment[] = [];
  function advance({ time, rate, motion, epoch: nextEpoch }: CommentFrame) {
    if (epoch !== nextEpoch) {
      epoch = nextEpoch;
      lanes = createLanes(width, height, measure, layout);
      active = [];
      const oldest = time - lanes.maxAge * rate;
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
      const cue = lanes.place(comment, motion - (time - comment.timeSeconds) / rate);
      if (cue) active.push(cue);
    }
    active = active.filter(cue => motion < cue.end);
  }
  return {
    lineHeight: lanes.lineHeight, speed: lanes.speed,
    visible(frame: CommentFrame) {
      advance(frame);
      return active.map(cue => position(cue, width, lanes.speed, frame.motion));
    },
    // The native renderer needs a short lookahead. Predict on a copy so a rate
    // change can reschedule future comments without moving any current ones.
    window(frame: CommentFrame, ahead: number) {
      advance(frame);
      const rows = lanes.rows.map(lane => ({ ...lane })), cues = active.slice();
      for (let i = index; i < sorted.length; i++) {
        const comment = sorted[i]!;
        if (comment.timeSeconds >= frame.time + ahead) break;
        const cue = lanes.place(comment, frame.motion + (comment.timeSeconds - frame.time) / frame.rate, rows);
        if (cue) cues.push(cue);
      }
      return cues;
    },
  };
}
