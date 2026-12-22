import type { SegmentSettings, SourceChapter, SourceMediaSegment, SourceTimelinePreview } from '@mediamanager/plugin-sdk';
import type { message } from '@mediamanager/i18n';
import { formatPlaybackTime } from '@mediamanager/host-core/player-osd';
import { useEffect, useMemo, useReducer, useState } from 'react';

// The shared scrubber only sees a frame provider. Keep the command protocol
// and its transport out of the isolated site player.
export interface NativePreviewSource {
  revision: number;
  open(revision: number): {
    hover(seconds: number, show: (image: string) => void): void;
    cancel(): void;
  };
}

export function useNativePreview(source: NativePreviewSource | undefined, target: number | undefined) {
  const revision = source?.revision, open = source?.open;
  const channel = useMemo(() => revision && open ? open(revision) : undefined, [revision, open]);
  const [frame, setFrame] = useState<{ owner: typeof channel; seconds: number; image: string }>();
  useEffect(() => {
    if (!channel || target === undefined) { setFrame(undefined); return; }
    channel.hover(target, image => setFrame({ owner: channel, seconds: target, image }));
    return channel.cancel;
  }, [channel, target]);
  return frame && frame.owner === channel && frame.seconds === target ? frame.image : undefined;
}

type Chapter = SourceChapter & { end?: number };

/** Match the most recently started active chapter, even when it has no title. */
export function chapterIndexAt(chapters: readonly Chapter[] | undefined, seconds: number) {
  if (!chapters?.length || !Number.isFinite(seconds)) return -1;
  let low = 0, high = chapters.length;
  while (low < high) {
    const mid = Math.floor((low + high) / 2);
    if (chapters[mid]!.start <= seconds) low = mid + 1;
    else high = mid;
  }
  for (let i = low - 1; i >= 0; i--) {
    const chapter = chapters[i]!;
    // Implicit ranges end at the next start. An explicit range can outlast a nested chapter.
    if (chapter.end === undefined ? i === low - 1 : seconds < chapter.end) return i;
  }
  return -1;
}

export function chapterTitleAt(chapters: readonly Chapter[] | undefined, seconds: number) {
  return chapters?.[chapterIndexAt(chapters, seconds)]?.title.trim() || undefined;
}

// Server-generated labels follow the server's locale, independent of the UI.
// Unicode decimal digits occur in consecutive sets of ten, starting at zero.
function decimalDigit(digit: string) {
  const code = digit.codePointAt(0)!;
  let first = code;
  while (/\p{Nd}/u.test(String.fromCodePoint(first - 1))) first--;
  return String((code - first) % 10);
}

/** Leave regular, numbered seek points in the chapter menu, off the scrubber. */
export function timelineChapters(chapters: readonly Chapter[] | undefined) {
  if (!chapters || chapters.length < 2 || chapters[0]!.start !== 0) return chapters;
  const step = chapters[1]!.start;
  // Two points alone supply no evidence of repetition. Require a whole minute.
  if (!Number.isInteger(step) || step <= 0 || (chapters.length === 2 && step % 60 !== 0)) return chapters;
  let template: string | undefined;
  for (const [index, chapter] of chapters.entries()) {
    if (chapter.start !== step * index) return chapters;
    const title = chapter.title.trim();
    if (!title) continue;
    const match = /^(\D*)(\d+)(\D*)$/.exec(title.replace(/\p{Nd}/gu, decimalDigit));
    if (!match || Number(match[2]) !== index + 1) return chapters;
    const pattern = match[1] + '#' + match[3];
    if (template !== undefined && pattern !== template) return chapters;
    template = pattern;
  }
  return undefined;
}

export function resumeChapterIndex({ chapters, position, duration }: { chapters: readonly Chapter[]; position: number; duration: number }) {
  return position > 0 && position < duration ? chapterIndexAt(chapters, position) : -1;
}

// The isolated site player supplies its own translations.
export function chapterName(chapter: SourceChapter, index: number, t: typeof message) {
  return chapter.title.trim() || t('player:numberedChapter', { number: index + 1 });
}

export function chapterOption(chapter: SourceChapter, index: number, t: typeof message) {
  return formatPlaybackTime(chapter.start) + ' · ' + chapterName(chapter, index, t);
}

interface SegmentCandidate {
  key: string;
  segment: SourceMediaSegment;
  end: number;
  automatic: boolean;
}

export function segmentAt(segments: readonly SourceMediaSegment[] | undefined, time: number, duration: number,
  settings?: SegmentSettings, used?: ReadonlySet<string>) {
  if (!segments || !Number.isFinite(time) || !Number.isFinite(duration) || duration <= time) return;
  let result: SegmentCandidate | undefined;
  for (const segment of segments) {
    const { start, kind } = segment, end = Math.min(duration, segment.end);
    if (!Number.isFinite(start) || !Number.isFinite(segment.end) || start < 0 || time < start || time >= end) continue;
    if (kind === 'intro' && (segment.inferredEnd || segment.end > duration)) continue;
    const action = settings?.[`${kind}Skip`] ?? (kind === 'intro' || kind === 'outro' ? 'ask' : 'never');
    const key = JSON.stringify([kind, start, segment.end]);
    if (action === 'never' || used?.has(key)) continue;
    if (result && (end > result.end || end === result.end && start <= result.segment.start)) continue;
    result = { key, segment, end, automatic: action === 'automatic' && !segment.inferredEnd };
  }
  return result;
}

export function useSegmentSkip(owner: unknown, segments: readonly SourceMediaSegment[] | undefined,
  state: { time: number; duration: number; paused: boolean; ended: boolean; seekable?: boolean } | undefined,
  settings: SegmentSettings | undefined, seek: (time: number) => void) {
  const run = useMemo(() => ({ used: new Set<string>(), pending: undefined as number | undefined }), [owner]);
  const [, update] = useReducer(value => value + 1, 0);
  const time = state?.time ?? NaN;
  const candidate = state && state.seekable !== false && !state.ended ?
    segmentAt(segments, time, state.duration, settings, run.used) : undefined;
  function consume(skip: boolean) {
    if (!candidate || run.used.has(candidate.key)) return;
    run.used.add(candidate.key);
    if (skip) {
      // Ignore overlapping intervals while a decoder or the room still reports the old clock.
      run.pending = time;
      seek(candidate.end);
    }
    update();
  }
  const pending = run.pending === time;
  useEffect(() => {
    if (pending) return;
    run.pending = undefined;
    if (candidate?.automatic && !state?.paused) consume(true);
  }, [run, pending, candidate?.key, candidate?.automatic, state?.paused]);
  if (!candidate || pending || candidate.automatic && !state?.paused) return;
  return { segment: candidate.segment, skip: () => consume(true), dismiss: () => consume(false) };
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
    if (frame?.url && Number.isFinite(frame.time) && frame.time >= 0) {
      return { url: frame.url, aspectRatio: source.aspectRatio, columns: 1, rows: 1, column: 0, row: 0 };
    }
    return;
  }
  if (!Number.isFinite(source.intervalSeconds) || source.intervalSeconds <= 0 || !source.urlTemplate?.includes('{index}')
    || ![source.frameCount, source.columns, source.rows, source.width, source.height,
      source.columns * source.width, source.rows * source.height, source.columns * source.rows]
      .every(value => Number.isSafeInteger(value) && value > 0)) return;
  const index = Math.min(source.frameCount - 1, Math.floor(time / source.intervalSeconds));
  const framesPerSheet = source.columns * source.rows;
  const tile = index % framesPerSheet;
  return {
    url: source.urlTemplate.replace('{index}', String(Math.floor(index / framesPerSheet))),
    aspectRatio: source.width / source.height, columns: source.columns, rows: source.rows,
    column: tile % source.columns, row: Math.floor(tile / source.columns),
  };
}

// A library may keep an index while one thumbnail sheet has been removed.
// Only that sheet falls back to the player's own frames. Never let a late load
// after its deadline interrupt an in-flight local decode or restart the timer.
export function timelineSheets(source: SourceTimelinePreview | undefined, redraw: () => void) {
  const receipts = new Map<string, boolean>();
  return {
    frame(seconds: number | undefined) {
      const tile = seconds === undefined ? undefined : timelineFrame(source, seconds);
      return tile && receipts.get(tile.url) !== false ? tile : undefined;
    },
    cached(url: string) { return receipts.get(url) === true; },
    settle(url: string, loaded: boolean) {
      if (receipts.get(url) === false) return;
      receipts.delete(url);
      if (receipts.size >= 64) receipts.delete(receipts.keys().next().value!);
      receipts.set(url, loaded);
      if (!loaded) redraw();
    },
  };
}

export function useTimelineSheets(source: SourceTimelinePreview | undefined, owner: unknown) {
  const [, redraw] = useReducer(value => value + 1, 0);
  return useMemo(() => timelineSheets(source, redraw), [source, owner]);
}
