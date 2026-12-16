import type { QueuedTrack } from '@mediamanager/app-state/music';
import type { IconName } from '@mediamanager/design-tokens';
import { formatPlaybackTime } from '@mediamanager/i18n';
import { useMessages } from '@mediamanager/i18n/react';
import { useLayoutEffect, useRef, useState, type PointerEvent, type Ref } from 'react';
import { Icon } from './icon';
import { IconButton } from './library-heading';
import { MediaImage } from './media-image';
import { computeMiniPlayerArchPath } from './mini-player-arc';
import { AnchoredPopover } from './selection-controls';

type MusicAction = { icon: IconName; label: string; run: () => void; narrow?: boolean };

export function MusicActions({ title, actions, compact }: { title: string; actions: MusicAction[]; compact?: boolean }) {
  const t = useMessages(), trigger = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  return <>
    <IconButton ref={trigger} label={t('home:moreActions', { name: title })} icon="more"
      className={compact ? 'mm-mini-player-btn' : undefined} aria-haspopup="dialog" aria-expanded={open} onClick={() => setOpen(true)} />
    {open && <AnchoredPopover title={title} className="music-actions" align="end" trigger={trigger} onClose={() => setOpen(false)}>
      {actions.map(action => <button key={action.icon} className="anchored-popover-item" data-narrow={action.narrow}
        onClick={() => { setOpen(false); action.run(); }}><Icon name={action.icon} size={18} />{action.label}</button>)}
    </AnchoredPopover>}
  </>;
}

export function MiniPlayer({ track, time, duration, seek, restoreButton, restore, previous, next, toggle, paused, queue,
  lyrics, stop, error, retry }: {
  track: QueuedTrack['track']; time: number; duration: number; seek?: (time: number) => void;
  restoreButton: Ref<HTMLButtonElement>; restore(): void; previous?: () => void; next?: () => void;
  toggle?: () => void; paused: boolean; queue: MusicAction; lyrics?: () => void; stop(): void; error?: string; retry?: () => void;
}) {
  const t = useMessages();
  const progress = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(504);
  const [rtl, setRtl] = useState(() => document.documentElement.dir === 'rtl');
  const [preview, setPreview] = useState<number>();
  const pointer = useRef<number | undefined>(undefined);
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
  const position = Math.min(duration || time, preview ?? time);
  const elapsed = formatPlaybackTime(position), total = formatPlaybackTime(duration);
  const percent = duration > 0 ? position / duration * 100 : 0;
  const path = computeMiniPlayerArchPath(width, rtl);
  function dragTime(event: PointerEvent<HTMLInputElement>) {
    const box = event.currentTarget.getBoundingClientRect();
    const x = Math.min(1, Math.max(0, (event.clientX - box.left) / box.width));
    return (rtl ? 1 - x : x) * duration;
  }
  function cancel(event: PointerEvent<HTMLInputElement>) {
    if (pointer.current !== event.pointerId) return;
    pointer.current = undefined;
    setPreview(undefined);
  }
  const more: MusicAction[] = [queue];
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
    {seek && duration > 0 && <input className="mm-mini-player-scrub-hit" type="range" min={0} max={duration} step={1}
      aria-label={t('player:seek')} aria-valuetext={t('player:seekPosition', { position: elapsed, duration: total })}
      value={position} onChange={event => { if (pointer.current === undefined) seek(event.currentTarget.valueAsNumber); }}
      onPointerDown={event => {
        if (!event.isPrimary || event.button !== 0 || pointer.current !== undefined) return;
        // Preview locally. A committed seek may start a new transcode.
        event.preventDefault();
        event.currentTarget.setPointerCapture(event.pointerId);
        pointer.current = event.pointerId;
        setPreview(dragTime(event));
      }}
      onPointerMove={event => { if (pointer.current === event.pointerId) setPreview(dragTime(event)); }}
      onPointerUp={event => {
        if (pointer.current !== event.pointerId) return;
        cancel(event);
        seek(dragTime(event));
      }}
      onLostPointerCapture={cancel} onPointerCancel={cancel} />}
    <button className="music-playing-title mm-mini-player-lead" ref={restoreButton} onClick={restore}
      title={t('library:nowPlaying') + ' · ' + track.title}>
      <span className="mm-mini-player-cover" aria-hidden="true">
        <MediaImage variant="micro" src={track.posterUrl} fallback={<Icon name={track.isAudiobook ? 'book-open' : 'music'} size={18} />} />
      </span>
      <span className="mm-mini-player-meta">
        <strong className="mm-mini-player-title" dir="auto">{track.title}</strong>
        {error ? <span className="mm-mini-player-sub" role="alert" title={error}>{error}</span> :
          <span className="mm-mini-player-sub">
            {track.artist && preview === undefined && <bdi>{track.artist}</bdi>}
            <bdi>{elapsed}{duration > 0 && (!track.artist || preview !== undefined) && ' / ' + total}</bdi>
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
      <MusicActions title={track.title} actions={more} compact />
    </div>
  </>;
}
