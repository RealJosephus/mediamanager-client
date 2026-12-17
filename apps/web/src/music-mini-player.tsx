import type { QueuedTrack } from '@mediamanager/app-state/music';
import { formatPlaybackTime } from '@mediamanager/i18n';
import { useMessages } from '@mediamanager/i18n/react';
import { useLayoutEffect, useRef, useState, type Ref } from 'react';
import { Icon } from './icon';
import { useSeekRange } from './transport-gestures';
import { IconButton } from './library-heading';
import { MediaImage } from './media-image';
import { computeMiniPlayerArchPath } from './mini-player-arc';
import { MoreActions, type MenuAction } from './selection-controls';

export function MiniPlayer({ track, time, duration, seek, restoreButton, restore, previous, next, toggle, paused, queue,
  lyrics, stop, error, retry }: {
  track: QueuedTrack['track']; time: number; duration: number; seek?: (time: number) => void;
  restoreButton: Ref<HTMLButtonElement>; restore(): void; previous?: () => void; next?: () => void;
  toggle?: () => void; paused: boolean; queue: MenuAction; lyrics?: () => void; stop(): void; error?: string; retry?: () => void;
}) {
  const t = useMessages();
  const progress = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(504);
  const [rtl, setRtl] = useState(() => document.documentElement.dir === 'rtl');
  const { range, position, dragging } = useSeekRange(time, duration, seek);
  useLayoutEffect(() => {
    const node = progress.current!;
    const sync = () => {
      if (node.offsetWidth) setWidth(node.offsetWidth);
      setRtl(getComputedStyle(node).direction === 'rtl');
    };
    sync();
    const resize = new ResizeObserver(sync);
    resize.observe(node);
    const dir = new MutationObserver(sync);
    dir.observe(document.documentElement, { attributes: true, attributeFilter: ['dir'] });
    return () => { resize.disconnect(); dir.disconnect(); };
  }, []);
  const elapsed = formatPlaybackTime(position), total = formatPlaybackTime(duration);
  const percent = duration > 0 ? position / duration * 100 : 0;
  const path = computeMiniPlayerArchPath(width, rtl);
  const more: MenuAction[] = [queue];
  if (lyrics) more.push({ icon: 'subtitles', label: t('library:lyrics'), run: lyrics });
  if (previous) more.push({ icon: 'previous', label: t('library:previousTrack'), run: previous, narrow: true });
  more.push({ icon: 'stop', label: t('player:stop'), run: stop });
  return <>
    <div ref={progress} className="mm-mini-player-progress" aria-hidden="true">
      <svg className="mm-mini-player-progress-svg" viewBox={'0 0 ' + width + ' 58'}>
        <path className="mm-mini-player-arc-track" d={path} />
        <path className="mm-mini-player-arc-fill" d={path} pathLength={100} strokeDasharray={100}
          strokeDashoffset={(100 - percent).toFixed(2)} style={{ opacity: percent <= 0.2 ? 0 : 1 }} />
      </svg>
    </div>
    {seek && duration > 0 && <input className="mm-mini-player-scrub-hit" type="range" step={1} {...range} value={Math.round(position)}
      aria-label={t('player:seek')} aria-valuetext={t('player:seekPosition', { position: elapsed, duration: total })} />}
    <button className="music-playing-title mm-mini-player-lead" ref={restoreButton} onClick={restore}
      title={t('library:nowPlaying') + ' · ' + track.title}>
      <span className="mm-mini-player-cover" aria-hidden="true">
        <MediaImage variant="micro" src={track.posterUrl} fallback={<Icon name={track.isAudiobook ? 'book-open' : 'music'} size={18} />} />
      </span>
      <span className="mm-mini-player-meta">
        <strong className="mm-mini-player-title" dir="auto">{track.title}</strong>
        {error ? <span className="mm-mini-player-sub" role="alert" title={error}>{error}</span> :
          <span className="mm-mini-player-sub">
            {track.artist && !dragging && <bdi>{track.artist}</bdi>}
            <bdi>{elapsed}{duration > 0 && (!track.artist || dragging) && ' / ' + total}</bdi>
          </span>}
      </span>
    </button>
    <div className="mm-mini-player-controls">
      <IconButton className="mm-mini-player-btn mm-mini-player-prev" icon="previous" size={16}
        disabled={!previous} onClick={previous} label={t('library:previousTrack')} />
      <IconButton className="mm-mini-player-btn mm-mini-player-btn--play" size={17} disabled={!retry && !toggle}
        onClick={retry ?? toggle} label={t(retry ? 'common:retry' : paused ? 'common:play' : 'common:pause')}
        icon={retry ? 'reload' : paused ? 'play' : 'pause'} />
      <IconButton className="mm-mini-player-btn" icon="next" size={16} disabled={!next} onClick={next} label={t('library:nextTrack')} />
      <MoreActions title={track.title} actions={more} className="mm-mini-player-btn" />
    </div>
  </>;
}
