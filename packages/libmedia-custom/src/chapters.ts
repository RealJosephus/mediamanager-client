export interface PlaybackChapter {
  start: number;
  end?: number;
  title: string;
}

export interface EngineChapter {
  start: bigint;
  end: bigint;
  timeBase: { num: number; den: number };
  metadata: Record<string, unknown>;
}

export function engineChapters(chapters: readonly EngineChapter[] = []): PlaybackChapter[] {
  const result: PlaybackChapter[] = [];
  for (const chapter of chapters) {
    const { num, den } = chapter.timeBase;
    if (chapter.start < 0n || !(num > 0 && den > 0)) continue;
    result.push({
      start: Number(chapter.start) * num / den,
      end: chapter.end < 0n ? undefined : Number(chapter.end) * num / den,
      title: typeof chapter.metadata.title === 'string' ? chapter.metadata.title.trim() : '',
    });
  }
  return result.sort((a, b) => a.start - b.start);
}
