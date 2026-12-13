import type { CommentLayout } from '@mediamanager/app-state/danmaku';
import type { DanmakuComment } from '@mediamanager/plugin-sdk';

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
