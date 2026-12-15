import type { CommentLayout } from '@mediamanager/app-state/danmaku';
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
  end: number;
}

export function danmakuFont(height: number, layout?: CommentLayout) {
  return Math.round(Math.max(16, Math.min(32, Math.round(height / 18))) * (layout?.fontScale ?? 1));
}

export function layoutDanmaku(comments: readonly DanmakuComment[], width: number, height: number, measure: (text: string) => number, layout?: CommentLayout) {
  const lineHeight = danmakuFont(height, layout) + 8;
  const lanes = Array.from({ length: Math.max(1, Math.floor(height * (layout?.area ?? 100) / 100 / lineHeight)) }, () => ({ free: 0, scrollAfter: 0 }));
  const speed = Math.max(1, width * (layout?.speed ?? 1) / 6);
  const placed: PlacedComment[] = [];
  let maxAge = 0;
  const sorted = comments.filter(cue => cue.text && Number.isFinite(cue.timeSeconds) && cue.timeSeconds >= 0)
    .sort((a, b) => a.timeSeconds - b.timeSeconds);
  for (const comment of sorted) {
    const scroll = !comment.mode || comment.mode === 'scroll';
    const bottom = comment.mode === 'bottom';
    for (let i = 0; i < lanes.length; i++) {
      const index = bottom ? lanes.length - i - 1 : i;
      const lane = lanes[index]!;
      if (comment.timeSeconds < (scroll ? lane.scrollAfter : lane.free)) continue;
      const textWidth = Math.min(width, Math.ceil(measure(comment.text)) + 6);
      const age = scroll ? (width + textWidth) / speed : 4;
      const end = comment.timeSeconds + age;
      lane.free = Math.max(end, lane.free);
      // Scrolling comments share a constant velocity. The next one may enter once this tail has cleared the edge.
      lane.scrollAfter = scroll ? comment.timeSeconds + (textWidth + 10) / speed : end;
      placed.push({ comment, width: textWidth, y: index * lineHeight, end });
      maxAge = Math.max(maxAge, age);
      break;
    }
  }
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
    const fixed = cue.comment.mode === 'top' || cue.comment.mode === 'bottom';
    active.push({ cue, x: fixed ? (width - cue.width) / 2 : width - elapsed * speed });
  }
  return active;
}
