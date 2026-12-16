import { lyricText, type TrackLyrics } from '@mediamanager/app-state/music';
import { useMessages } from '@mediamanager/i18n/react';
import { useLayoutEffect, useRef } from 'react';
import { EmptyState } from './empty-state';

export function MusicLyrics({ lyrics, time, seek }: { lyrics: TrackLyrics; time: number; seek?: (time: number) => void }) {
  const t = useMessages(), list = useRef<HTMLDivElement>(null);
  const active = lyrics.activeLine(time);
  useLayoutEffect(() => {
    const pane = list.current, row = pane?.children[Math.max(0, active)];
    if (!pane || !row || active < 0) return;
    function center() {
      if (!pane || !row || (pane.contains(document.activeElement) && document.activeElement?.matches(':focus-visible'))) return;
      pane.scrollTop += row.getBoundingClientRect().top - pane.getBoundingClientRect().top - (pane.clientHeight - row.clientHeight) / 2;
    }
    const observer = new ResizeObserver(center);
    observer.observe(pane);
    center();
    return () => observer.disconnect();
  }, [active, lyrics.lines]);
  if (lyrics.error) return <EmptyState role="alert" icon="subtitles" title={t(lyrics.error)}>
    <button className="secondary" onClick={lyrics.retry}>{t('common:retry')}</button>
  </EmptyState>;
  if (lyrics.loading || !lyrics.lines.length) return <EmptyState icon="subtitles" title={t(lyrics.loading ? 'library:loading' : 'library:noLyrics')} />;
  return <div className="music-lyrics" role="region" aria-label={t('library:lyrics')} ref={list} tabIndex={0}
    data-synced={lyrics.lines.some(line => line.start !== undefined) || undefined}>
    {lyrics.lines.map((line, i) => {
      const current = i === active, start = line.start;
      const text = current ? lyricText(line, time).map((part, j) => <span key={j} className={part.current ? 'current-word' : undefined}>{part.text}</span>) : line.text;
      return start !== undefined && seek && line.text.trim()
        ? <button type="button" key={i} aria-current={current ? 'time' : undefined} dir="auto" onClick={() => seek(start)}>{text}</button>
        : <p key={i} dir="auto" aria-current={current ? 'time' : undefined}>{text}</p>;
    })}
  </div>;
}
