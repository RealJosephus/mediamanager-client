import { timelineFrame } from '@mediamanager/app-state/timeline';
import { formatPlaybackTime } from '@mediamanager/i18n';
import { useMessages } from '@mediamanager/i18n/react';
import { chapterTitleAt, type PlaybackChapter } from '@mediamanager/libmedia-custom/chapters';
import type { SourceTimelinePreview } from '@mediamanager/plugin-sdk';
import { useEffect, useRef, useState, type CSSProperties } from 'react';
import type { FilePlayback } from './file-player';
import { watchPlayedFrames } from './played-frames';

export function useIdleControls(playingTitle: string | null | undefined) {
  const stage = useRef<HTMLElement>(null);
  const [inactive, setInactive] = useState(false);
  useEffect(() => {
    const node = stage.current;
    if (!node || !playingTitle) { setInactive(false); return; }
    let timer: number;
    const show = () => {
      clearTimeout(timer);
      setInactive(false);
      timer = window.setTimeout(() => setInactive(true), 3000);
    };
    // Keep the tap's original hit target until the browser has dispatched its click.
    const pointer = (event: PointerEvent) => { if (event.pointerType !== 'touch') show(); };
    const events = ['click', 'keydown', 'focusin'];
    node.addEventListener('pointermove', pointer);
    node.addEventListener('pointerdown', pointer);
    for (const event of events) node.addEventListener(event, show);
    show();
    return () => {
      clearTimeout(timer);
      node.removeEventListener('pointermove', pointer);
      node.removeEventListener('pointerdown', pointer);
      for (const event of events) node.removeEventListener(event, show);
    };
  }, [playingTitle]);
  return { stage, inactive };
}

type IconName = 'folder' | 'play' | 'pause' | 'expand' | 'close' | 'film' | 'check' | 'down';
export function Icon({ name }: { name: IconName }) {
  const paths = { folder: 'M3 7V5h6l2 2h10v12H3z', play: 'm8 5 11 7-11 7z', pause: 'M8 5v14M16 5v14',
    expand: 'M8 3H3v5m13-5h5v5M3 16v5h5m13-5v5h-5', close: 'm6 6 12 12M18 6 6 18',
    check: 'm5 12 4 4 10-10', down: 'm6 9 6 6 6-6',
    film: 'M3 5h18v14H3zM7 5v14M17 5v14M3 9h4m-4 6h4m10-6h4m-4 6h4' };
  return <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d={paths[name]} /></svg>;
}
export interface TransportState {
  time: number;
  duration: number;
  seekable?: boolean;
  paused: boolean;
  ended: boolean;
}

interface Props {
  state: TransportState;
  mediaId?: number | string;
  video?: HTMLVideoElement;
  chapters?: readonly PlaybackChapter[];
  timelinePreview?: SourceTimelinePreview;
  immersive: boolean;
  onToggle(): void;
  onSeek(seconds: number): void;
  onFull(): void;
  onStop(): void;
}

function pageSeek(chapters: readonly PlaybackChapter[] | undefined, time: number, duration: number, forward: boolean) {
  if (!chapters?.length) return Math.max(0, Math.min(duration, time + (forward ? 30 : -30)));
  if (forward) return Math.min(duration, chapters.find(chapter => chapter.start > time)?.start ?? duration);
  for (let i = chapters.length - 1; i >= 0; i--) {
    if (chapters[i]!.start < time) return chapters[i]!.start;
  }
  return 0;
}

function SeekBar({ state, mediaId, video, chapters, timelinePreview, onSeek }: Pick<Props,
  'state' | 'mediaId' | 'video' | 'chapters' | 'timelinePreview' | 'onSeek'>) {
  const t = useMessages();
  const frames = useRef<ReturnType<typeof watchPlayedFrames> | null>(null);
  const source = video ?? mediaId;
  const keyboard = useRef<{ source: typeof source; from: number; to: number } | null>(null);
  const [preview, setPreview] = useState<{ source: typeof source; seconds: number; x: number; url?: string }>();
  const [unavailableSheet, setUnavailableSheet] = useState<string>();
  const duration = Number.isFinite(state.duration) && state.duration > 0 ? state.duration : 0;
  const canSeek = duration > 0 && state.seekable !== false;
  useEffect(() => {
    setPreview(undefined);
    setUnavailableSheet(undefined);
    keyboard.current = null;
    if (!video || !canSeek) return;
    const cache = watchPlayedFrames(video, (start, end, url) => {
      setPreview(p => p?.source === video && p.seconds >= start && p.seconds < end ? { ...p, url } : p);
    });
    frames.current = cache;
    return () => { frames.current = null; cache.close(); };
  }, [source, video, canSeek]);
  function show(input: HTMLInputElement, clientX?: number, time = input.valueAsNumber) {
    if (!canSeek) return;
    const bounds = input.getBoundingClientRect();
    if (!bounds.width) return;
    const rtl = getComputedStyle(input).direction === 'rtl';
    const progress = time / duration;
    const position = clientX === undefined ? (rtl ? 1 - progress : progress)
      : Math.max(0, Math.min(1, (clientX - bounds.left) / bounds.width));
    const seconds = clientX === undefined ? time : (rtl ? 1 - position : position) * duration;
    setPreview({ source, seconds, x: input.offsetLeft + position * input.offsetWidth, url: frames.current?.at(seconds) });
  }
  const hide = () => setPreview(undefined);
  const currentChapter = chapterTitleAt(chapters, state.time);
  const previewChapter = preview && chapterTitleAt(chapters, preview.seconds);
  const tile = preview && timelineFrame(timelinePreview, preview.seconds);
  const times = { position: formatPlaybackTime(state.time), duration: formatPlaybackTime(duration) };
  const valueText = currentChapter ? t('player:seekChapterPosition', { ...times, chapter: currentChapter }) : t('player:seekPosition', times);
  return <><input aria-label={t('player:seek')} type="range" min="0" max={duration} step="0.05" value={state.time} disabled={!canSeek}
    aria-valuetext={duration > 0 ? valueText : undefined}
    aria-description={canSeek ? t(chapters?.length ? 'player:seekChapterKeys' : 'player:seekTimeKeys') : undefined}
    onKeyDown={e => {
      if (e.altKey || e.ctrlKey || e.metaKey || !['Home', 'End', 'PageUp', 'PageDown'].includes(e.key)) {
        keyboard.current = null;
        return;
      }
      e.preventDefault();
      if (!canSeek) return;
      // Repeated keys can arrive before libmpv reports a seek, or while its clock is rounded to a frame.
      const last = keyboard.current;
      const current = last && last.source === source && (state.time === last.from || Math.abs(state.time - last.to) < 0.1)
        ? last.to : state.time;
      const time = e.key === 'Home' ? 0 : e.key === 'End' ? duration : pageSeek(chapters, current, duration, e.key === 'PageUp');
      keyboard.current = { source, from: state.time, to: time };
      show(e.currentTarget, undefined, time);
      onSeek(time);
    }}
    onPointerMove={e => { if (e.pointerType !== 'touch' || e.buttons) show(e.currentTarget, e.clientX); }}
    onPointerDown={e => { keyboard.current = null; show(e.currentTarget, e.clientX); }} onPointerLeave={hide} onPointerCancel={hide}
    onPointerUp={e => { if (e.pointerType === 'touch') hide(); }}
    onBlur={() => { keyboard.current = null; hide(); }} onFocus={e => { if (e.currentTarget.matches(':focus-visible')) show(e.currentTarget); }}
    onChange={e => {
      keyboard.current = null;
      if (e.currentTarget.matches(':focus-visible')) show(e.currentTarget);
      onSeek(e.currentTarget.valueAsNumber);
    }} />
    {preview && preview.source === source && canSeek && <div className="seek-preview" aria-hidden="true" style={{ '--preview-x': preview.x + 'px' } as CSSProperties}>
      {tile && unavailableSheet !== tile.url
        ? <span className="seek-preview-tile" style={{ aspectRatio: tile.aspectRatio }}>
          <img crossOrigin="anonymous" src={tile.url} alt="" referrerPolicy="no-referrer" onError={() => setUnavailableSheet(tile.url)}
            style={{ width: tile.columns * 100 + '%', height: tile.rows * 100 + '%',
              left: -tile.column * 100 + '%', top: -tile.row * 100 + '%' }} />
        </span> : preview.url && <img src={preview.url} alt="" />}
      {previewChapter && <span className="chapter" dir="auto">{previewChapter}</span>}
      <span className="time">{formatPlaybackTime(preview.seconds)}</span>
    </div>}</>;
}

export function PlaybackOutput({ player, onError }: {
  player: Pick<FilePlayback, 'systemFullscreen' | 'pictureInPicture'>;
  onError(reason: unknown): void;
}) {
  const t = useMessages();
  const { systemFullscreen, pictureInPicture } = player;
  if (!systemFullscreen && !pictureInPicture) return null;
  return <fieldset className="audio-options"><legend>{t('player:output')}</legend>
    {systemFullscreen && <button onClick={() => void systemFullscreen().catch(onError)}>{t('player:systemFullscreen')}</button>}
    {pictureInPicture && <button onClick={() => void pictureInPicture().catch(onError)}>{t('player:pictureInPicture')}</button>}
  </fieldset>;
}

export function Transport({ state, mediaId, video, chapters, timelinePreview, immersive, onToggle, onSeek, onFull, onStop }: Props) {
  const t = useMessages();
  const playLabel = state.ended ? t('common:replay') : state.paused ? t('common:play') : t('common:pause');
  return <div className="controls">
    <button aria-label={playLabel} onClick={onToggle}><Icon name={state.paused || state.ended ? 'play' : 'pause'} /></button>
    <span className="time">{formatPlaybackTime(state.time)}</span>
    <SeekBar state={state} mediaId={mediaId} video={video} chapters={chapters} timelinePreview={timelinePreview} onSeek={onSeek} />
    <span className="time">{formatPlaybackTime(state.duration > 0 ? state.duration : NaN)}</span>
    <button aria-label={immersive ? t('player:exitImmersive') : t('player:enterImmersive')} onClick={onFull}><Icon name="expand" /></button>
    <button aria-label={t('player:stop')} onClick={onStop}><Icon name="close" /></button>
  </div>;
}
