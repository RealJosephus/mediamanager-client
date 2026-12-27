import { assignCommentRows, occupiedRows } from '../../packages/app-state/src/subtitle-rows.ts';
import type { LineMetrics, TVComment } from './danmaku-timeline.ts';

// TV settings allow up to 13 lanes. This key is independent of the playback
// clock between transitions, keeping the native scene off the polling path.
export function playingLanes(cues: readonly TVComment[], time: number): number {
  let bits = 0;
  for (const cue of cues) if (cue.start <= time && time < cue.end) bits |= 1 << cue.lane;
  return bits;
}

export function protectComments(cues: readonly TVComment[] | undefined, playing: number, previous: ReadonlyMap<number, number>,
  blocked: number, height: number, metrics: LineMetrics) {
  if (!blocked || !cues?.length) return { cues, positions: new Map<number, number>() };
  const { top, lineHeight, step, lanes, bottom } = metrics;
  const live = new Set<number>(), future = new Set<number>();
  for (const cue of cues) (playing & (1 << cue.lane) ? live : future).add(cue.lane);
  const positions = new Map(previous);
  assignCommentRows(live, positions, blocked, height, top, lineHeight, step, lanes, bottom);

  // The six-second window also contains upcoming comments. They may use spare
  // space, but must never evict a line already on screen or change its path.
  const prediction = new Map<number, number>();
  if (future.size) {
    for (const y of positions.values()) blocked |= occupiedRows(y, y + lineHeight, height);
    assignCommentRows(future, prediction, blocked, height, top, lineHeight, step, lanes, bottom);
  }
  return { positions, cues: cues.flatMap(cue => {
    const y = positions.get(cue.lane) ?? prediction.get(cue.lane);
    return y === undefined ? [] : [{ ...cue, y }];
  }) };
}
