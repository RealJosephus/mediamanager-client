import type { SourceLyricLine } from '@mediamanager/plugin-sdk';
import { useEffect, useMemo, useState } from 'react';
import type { MusicLibraryApi, QueuedTrack } from './music.ts';

/** Keep the document's reading order, including untimed lines and stanza breaks. */
export function lyricTimeline(lines: readonly SourceLyricLine[]) {
  const timed = lines.flatMap((line, index) => line.start === undefined ? [] : [{ start: line.start, end: line.end, index }])
    .sort((a, b) => a.start - b.start);
  return (time: number) => {
    let low = 0, high = timed.length;
    while (low < high) {
      const mid = Math.floor((low + high) / 2);
      if (timed[mid]!.start <= time) low = mid + 1;
      else high = mid;
    }
    const line = timed[low - 1];
    return line && (line.end === undefined || time < line.end) ? line.index : -1;
  };
}

export function lyricText(line: SourceLyricLine, time: number) {
  const cues = line.cues ?? [];
  for (let i = cues.length - 1; i >= 0; i--) {
    const cue = cues[i]!;
    if (time >= cue.start && (cue.end === undefined || time < cue.end)) {
      return [{ text: line.text.slice(0, cue.from), current: false }, { text: line.text.slice(cue.from, cue.to), current: true },
        { text: line.text.slice(cue.to), current: false }];
    }
  }
  return [{ text: line.text, current: false }];
}

const empty: readonly SourceLyricLine[] = [];
type Document = { entry: QueuedTrack; sourceId?: string; lines: readonly SourceLyricLine[]; error?: 'library:forbidden' | 'library:expired' | 'library:lyricsError' };

export function useTrackLyrics(api: Pick<MusicLibraryApi, 'lyrics'>, entry: QueuedTrack | undefined, sourceId: string | undefined, visible: boolean) {
  const [result, setResult] = useState<Document>();
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    setResult(undefined);
    if (!visible || !entry) return;
    let active = true;
    void api.lyrics(entry.track.id, entry.slotId, sourceId).then(lines => {
      if (active) setResult({ entry, sourceId, lines });
    }, reason => {
      const code = reason instanceof Error ? reason.message : '';
      if (active) setResult({ entry, sourceId, lines: empty,
        error: code === 'forbidden' ? 'library:forbidden' : code === 'unauthorized' ? 'library:expired' : 'library:lyricsError' });
    });
    return () => { active = false; };
  }, [api, entry, sourceId, visible, attempt]);
  const current = result && result.entry === entry && result.sourceId === sourceId ? result : undefined;
  const lines = current?.lines ?? empty;
  const activeLine = useMemo(() => lyricTimeline(lines), [lines]);
  return { lines, activeLine, loading: !current, error: current?.error, retry: () => setAttempt(n => n + 1) };
}
export type TrackLyrics = ReturnType<typeof useTrackLyrics>;
