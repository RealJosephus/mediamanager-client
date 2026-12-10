import type { DanmakuComment } from '@mediamanager/plugin-sdk';

export const laneCount = 10;
export const windowSeconds = 3;
const scrollSeconds = 8, fixedSeconds = 4;
export interface TVComment {
  start: number; end: number; lane: number; moving: boolean; color: string; text: string;
}

// Reserve the lane until its last glyph leaves. This bounds native text views even for
// a burst of thousands of short comments and makes placement identical after a seek.
export function placeComments(comments: readonly DanmakuComment[]) {
  const until = Array<number>(laneCount).fill(0);
  const placed: TVComment[] = [];
  for (const cue of [...comments].sort((a, b) => a.timeSeconds - b.timeSeconds)) {
    if (!cue.text || !Number.isFinite(cue.timeSeconds) || cue.timeSeconds < 0) continue;
    for (let i = 0; i < laneCount; i++) {
      const lane = cue.mode === 'bottom' ? laneCount - i - 1 : i;
      if (until[lane]! > cue.timeSeconds) continue;
      const moving = !cue.mode || cue.mode === 'scroll';
      const end = cue.timeSeconds + (moving ? scrollSeconds : fixedSeconds);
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
    if (placed[mid]!.start <= start - scrollSeconds) low = mid + 1;
    else high = mid;
  }
  const result = [];
  for (let i = low; i < placed.length && placed[i]!.start < start + 2 * windowSeconds; i++) {
    if (placed[i]!.end > start) result.push(placed[i]!);
  }
  return result;
}
