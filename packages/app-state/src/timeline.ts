import type { SourceMediaSegment, SourceTimelinePreview } from '@mediamanager/plugin-sdk';

export function activeMediaSegment(segments: readonly SourceMediaSegment[] | undefined, time: number, duration: number) {
  if (!segments || !Number.isFinite(time) || !Number.isFinite(duration) || duration <= time) return;
  return segments.find(segment => Number.isFinite(segment.start) && Number.isFinite(segment.end)
    && segment.start >= 0 && segment.start <= time && time < Math.min(duration, segment.end));
}

export const skipSegmentLabel = {
  intro: 'player:skipIntro', outro: 'player:skipOutro', recap: 'player:skipRecap',
  preview: 'player:skipPreview', commercial: 'player:skipCommercial',
} as const;

export interface TimelineFrame {
  url: string;
  aspectRatio: number;
  columns: number;
  rows: number;
  column: number;
  row: number;
}

export function timelineFrame(source: SourceTimelinePreview | undefined, time: number): TimelineFrame | undefined {
  if (!source || !Number.isFinite(time) || time < 0) return;
  if (source.kind === 'images') {
    let low = 0, high = source.frames.length;
    while (low < high) {
      const middle = Math.floor((low + high) / 2);
      if (source.frames[middle]!.time <= time) low = middle + 1;
      else high = middle;
    }
    const frame = source.frames[low - 1];
    if (frame) return { url: frame.url, aspectRatio: source.aspectRatio, columns: 1, rows: 1, column: 0, row: 0 };
    return;
  }
  if (source.frameCount < 1 || source.intervalSeconds <= 0 || source.columns < 1 || source.rows < 1) return;
  const index = Math.min(source.frameCount - 1, Math.floor(time / source.intervalSeconds));
  const framesPerSheet = source.columns * source.rows;
  const tile = index % framesPerSheet;
  return {
    url: source.urlTemplate.replace('{index}', String(Math.floor(index / framesPerSheet))),
    aspectRatio: source.width / source.height, columns: source.columns, rows: source.rows,
    column: tile % source.columns, row: Math.floor(tile / source.columns),
  };
}
