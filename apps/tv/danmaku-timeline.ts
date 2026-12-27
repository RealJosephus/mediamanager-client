import type { CommentLayout, commentMaskMode } from '@mediamanager/app-state/danmaku';
import type { DanmakuComment } from '@mediamanager/plugin-sdk';

export const laneCount = 10;
export const windowSeconds = 3;
export const topScrimPercent = 17;
const scrollSeconds = 8, fixedSeconds = 4;
// The isolated TV program imports this module without the React application.
export function commentLanes(layout?: CommentLayout) {
  return Math.max(1, Math.floor(laneCount * (layout?.area ?? 100) / 100 / (layout?.fontScale ?? 1)));
}
export function lineMetrics(height: number, layout: CommentLayout, controls?: { top: number; bottom: number }) {
  const top = controls ? Math.ceil(Math.max(controls.top, height * topScrimPercent / 100)) : 0;
  const available = Math.max(0, height - top - (controls?.bottom ?? 0));
  const lanes = commentLanes(layout);
  const limit = available * layout.area / 100;
  const preferred = height * 42 / 1080 * layout.fontScale;
  const font = Math.max(1, Math.floor(Math.min(preferred, limit / (1.25 * lanes))));
  const lineHeight = Math.floor(font * 1.25);
  const step = Math.max(0, limit - lineHeight) / Math.max(1, lanes - 1);
  return { top, font, lineHeight, step, lanes, bottom: top + limit };
}
export type LineMetrics = ReturnType<typeof lineMetrics>;
export interface TVComment {
  start: number; end: number; lane: number; moving: boolean; color: string; text: string;
  /** Shared screen position for both the React and masked ASS layers. */
  y?: number;
}

const empty: readonly TVComment[] = [];
export function commentLayers(cues: readonly TVComment[] = empty, mode: ReturnType<typeof commentMaskMode>) {
  if (mode === 'off') return { overlay: cues, masked: empty };
  if (mode === 'all') return { overlay: empty, masked: cues };
  return { overlay: cues.filter(cue => !cue.moving), masked: cues.filter(cue => cue.moving) };
}

// Reserve the lane until its last glyph leaves. This bounds native text views even for
// a burst of thousands of short comments and makes placement identical after a seek.
export function placeComments(comments: readonly DanmakuComment[], layout?: CommentLayout) {
  const lanes = commentLanes(layout);
  const travel = scrollSeconds / (layout?.speed ?? 1);
  const until = Array<number>(lanes).fill(0);
  const placed: TVComment[] = [];
  for (const cue of [...comments].sort((a, b) => a.timeSeconds - b.timeSeconds)) {
    if (!cue.text || !Number.isFinite(cue.timeSeconds) || cue.timeSeconds < 0) continue;
    for (let i = 0; i < lanes; i++) {
      const lane = cue.mode === 'bottom' ? lanes - i - 1 : i;
      if (until[lane]! > cue.timeSeconds) continue;
      const moving = !cue.mode || cue.mode === 'scroll';
      const end = cue.timeSeconds + (moving ? travel : fixedSeconds);
      placed.push({ start: cue.timeSeconds, end, lane, moving, color: /^#[\da-f]{6}$/i.test(cue.color ?? '') ? cue.color! : '#ffffff',
        text: cue.text.slice(0, 512) });
      until[lane] = end;
      break;
    }
  }
  return placed;
}

// Include one window of lookahead so a slow bridge reply doesn't interrupt scrolling.
export function commentWindow(placed: readonly TVComment[], start: number) {
  let low = 0, high = placed.length;
  while (low < high) {
    const mid = Math.floor((low + high) / 2);
    if (placed[mid]!.start <= start - scrollSeconds * 2) low = mid + 1;
    else high = mid;
  }
  const result = [];
  for (let i = low; i < placed.length && placed[i]!.start < start + 2 * windowSeconds; i++) {
    if (placed[i]!.end > start) result.push(placed[i]!);
  }
  return result;
}
