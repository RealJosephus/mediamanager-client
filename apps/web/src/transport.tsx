import { overlayFadeMs, useIdleOverlay } from '@mediamanager/app-state/idle-overlay';
import { timelineFrame } from '@mediamanager/app-state/timeline';
import { formatPlaybackTime } from '@mediamanager/i18n';
import { useMessages } from '@mediamanager/i18n/react';
import { chapterTitleAt, type PlaybackChapter } from '@mediamanager/libmedia-custom/chapters';
import { watchMatroskaPreviews, type MatroskaPreviewSource } from '@mediamanager/libmedia-custom/matroska-preview';
import type { SourceTimelinePreview } from '@mediamanager/plugin-sdk';
import { useEffect, useEffectEvent, useRef, useState, type CSSProperties } from 'react';
import type { FilePlayback } from './file-player';
import { watchPlayedFrames } from './played-frames';

export function useIdleControls(playingTitle: string | null | undefined) {
  const stage = useRef<HTMLElement>(null);
  const { inactive, wake: show } = useIdleOverlay(playingTitle);
  useEffect(() => {
    const node = stage.current;
    if (!node || !playingTitle) return;
    node.style.setProperty('--overlay-fade', overlayFadeMs + 'ms');
    // Keep the tap's original hit target until the browser has dispatched its click.
    const pointer = (event: PointerEvent) => { if (event.pointerType !== 'touch') show(); };
    const events = ['click', 'keydown', 'focusin', 'wheel', 'input'];
    node.addEventListener('pointermove', pointer);
    node.addEventListener('pointerdown', pointer);
    for (const event of events) node.addEventListener(event, show);
    show();
    return () => {
      node.removeEventListener('pointermove', pointer);
      node.removeEventListener('pointerdown', pointer);
      for (const event of events) node.removeEventListener(event, show);
    };
  }, [playingTitle, show]);
  return { stage, inactive, wake: show };
}

type IconName = 'folder' | 'play' | 'pause' | 'previous' | 'next' | 'expand' | 'close' | 'film' | 'check' | 'down';
export function Icon({ name }: { name: IconName }) {
  const paths = { folder: 'M3 7V5h6l2 2h10v12H3z', play: 'm8 5 11 7-11 7z', pause: 'M8 5v14M16 5v14',
    previous: 'M6 5v14m12-14L8 12l10 7z', next: 'M18 5v14M6 5l10 7-10 7z',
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
  cuePreview?: MatroskaPreviewSource;
  immersive: boolean;
  wake(): void;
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

function SeekBar({ state, mediaId, video, chapters, timelinePreview, cuePreview, onSeek }: Pick<Props,
  'state' | 'mediaId' | 'video' | 'chapters' | 'timelinePreview' | 'cuePreview' | 'onSeek'>) {
  const t = useMessages();
  const frames = useRef<ReturnType<typeof watchPlayedFrames> | null>(null);
  const cues = useRef<ReturnType<typeof watchMatroskaPreviews> | undefined>(undefined);
  const source = mediaId ?? video;
  const keyboard = useRef<{ source: typeof source; from: number; to: number } | null>(null);
  const [preview, setPreview] = useState<{ source: typeof source; seconds: number; x: number; url?: string }>();
  const [unavailableSheet, setUnavailableSheet] = useState<string>();
  const duration = Number.isFinite(state.duration) && state.duration > 0 ? state.duration : 0;
  const canSeek = duration > 0 && state.seekable !== false;
  useEffect(() => {
    setPreview(undefined);
    setUnavailableSheet(undefined);
    keyboard.current = null;
    if (!canSeek) return;
    const cache = video ? watchPlayedFrames(video, (start, end, url) => {
      setPreview(p => p && p.source === source && p.seconds >= start && p.seconds < end ? { ...p, url } : p);
    }) : null;
    frames.current = cache;
    if (cuePreview && !timelinePreview) {
      cues.current = watchMatroskaPreviews(cuePreview, seconds => {
        if (cache?.at(seconds)) return true;
        const buffered = video?.buffered;
        for (let i = 0; buffered && i < buffered.length; i++) {
          if (buffered.start(i) <= seconds && seconds < buffered.end(i)) return true;
        }
        return false;
      }, (seconds, url) => setPreview(p => p && p.source === source && p.seconds === seconds && !p.url ? { ...p, url } : p));
    }
    return () => {
      frames.current = null; cache?.close();
      cues.current?.close(); cues.current = undefined;
    };
  }, [source, video, canSeek, cuePreview, timelinePreview]);
  function show(input: HTMLInputElement, { clientX, time = input.valueAsNumber, hover = false }:
    { clientX?: number; time?: number; hover?: boolean } = {}) {
    if (!canSeek) return;
    const bounds = input.getBoundingClientRect();
    if (!bounds.width) return;
    const rtl = getComputedStyle(input).direction === 'rtl';
    const progress = time / duration;
    const position = clientX === undefined ? (rtl ? 1 - progress : progress)
      : Math.max(0, Math.min(1, (clientX - bounds.left) / bounds.width));
    const seconds = clientX === undefined ? time : (rtl ? 1 - position : position) * duration;
    let url = frames.current?.at(seconds);
    if (hover && !url) url = cues.current?.hover(seconds);
    else cues.current?.cancel();
    setPreview({ source, seconds, x: input.offsetLeft + position * input.offsetWidth, url });
  }
  const hide = () => { cues.current?.cancel(); setPreview(undefined); };
  const currentChapter = chapterTitleAt(chapters, state.time);
  const previewChapter = preview && chapterTitleAt(chapters, preview.seconds);
  const tile = preview && timelineFrame(timelinePreview, preview.seconds);
  const times = { position: formatPlaybackTime(state.time), duration: formatPlaybackTime(duration) };
  const valueText = currentChapter ? t('player:seekChapterPosition', { ...times, chapter: currentChapter }) : t('player:seekPosition', times);
  return <><input aria-label={t('player:seek')} aria-keyshortcuts="Home End PageUp PageDown ArrowLeft ArrowRight Shift+ArrowLeft Shift+ArrowRight J L" type="range" min="0" max={duration} step="0.05" value={state.time} disabled={!canSeek}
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
      show(e.currentTarget, { time });
      onSeek(time);
    }}
    onPointerMove={e => { if (e.pointerType !== 'touch' || e.buttons) show(e.currentTarget, { clientX: e.clientX, hover: !e.buttons }); }}
    onPointerDown={e => { keyboard.current = null; show(e.currentTarget, { clientX: e.clientX }); }} onPointerLeave={hide} onPointerCancel={hide}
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

function useTransportKeys({ state, mediaId, video, chapters, onToggle, onSeek, onStop, onFull, wake }: Props) {
  const toolbar = useRef<HTMLDivElement>(null);
  const pending = useRef<{ source: Props['mediaId'] | Props['video']; at: number; target: number; expires: number } | null>(null);
  const keydown = useEffectEvent((event: KeyboardEvent) => {
    const controls = toolbar.current, stage = controls?.parentElement;
    if (!controls || !stage || stage.closest('[inert], [hidden]') || document.hidden ||
      event.defaultPrevented || event.isComposing || event.altKey || event.ctrlKey || event.metaKey ||
      document.querySelector('dialog[open], [role="dialog"][aria-modal="true"], [role="listbox"]')) return;
    const target = event.target;
    if (target instanceof Element && target !== document.body && target !== document.documentElement) {
      if (!stage.contains(target) || target.closest('input, textarea, select, [contenteditable], [role="textbox"], [role="slider"], summary, a')) return;
      if (target.closest('button, [role="button"], [role="switch"]') && (!controls.contains(target) || event.key === ' ')) return;
    }
    const key = event.key.toLowerCase();
    const source = mediaId ?? video;
    const { duration, time, paused, ended } = state;
    const consume = () => { event.preventDefault(); wake(); };
    switch (key) {
      case ' ':
      case 'k':
      case 'mediaplaypause':
      case 'mediaplay':
      case 'mediapause':
        consume();
        if (event.repeat || (key === 'mediaplay' && !paused && !ended) || (key === 'mediapause' && (paused || ended))) return;
        onToggle(); return;
      case 'f':
      case 'mediastop':
        consume();
        if (!event.repeat) (key === 'f' ? onFull : onStop)();
        return;
    }
    if (state.seekable === false || !Number.isFinite(duration) || duration <= 0 || !Number.isFinite(time)) return;
    const previous = pending.current, now = performance.now();
    const base = previous && source === previous.source && previous.expires > now &&
      (Math.abs(time - previous.at) < 1 || Math.abs(time - previous.target) < 0.1) ? previous.target : time;
    let seconds: number;
    switch (key) {
      case 'home': seconds = 0; break;
      case 'end': seconds = duration; break;
      case 'pageup': case 'pagedown': case 'mediatracknext': case 'mediatrackprevious':
        seconds = pageSeek(chapters, base, duration, key === 'pageup' || key === 'mediatracknext'); break;
      case 'j': case 'l': seconds = base + (key === 'l' ? 10 : -10); break;
      case 'arrowright': case 'arrowleft': {
        const forward = (key === 'arrowright') !== (getComputedStyle(controls).direction === 'rtl');
        seconds = base + (forward ? 1 : -1) * (event.shiftKey ? 30 : 5);
        break;
      }
      default:
        if (!/^[0-9]$/.test(key)) return;
        seconds = duration * Number(key) / 10;
    }
    consume();
    const next = Math.max(0, Math.min(duration, seconds));
    pending.current = { source, at: time, target: next, expires: now + 1000 };
    onSeek(next);
  });
  useEffect(() => {
    const cancel = () => { pending.current = null; };
    const handler = (event: KeyboardEvent) => keydown(event);
    window.addEventListener('keydown', handler);
    window.addEventListener('pointerdown', cancel, true);
    window.addEventListener('focusin', cancel);
    return () => {
      window.removeEventListener('keydown', handler);
      window.removeEventListener('pointerdown', cancel, true);
      window.removeEventListener('focusin', cancel);
    };
  }, []);
  return toolbar;
}

export function Transport(props: Props) {
  const toolbar = useTransportKeys(props);
  const { state, mediaId, video, chapters, timelinePreview, cuePreview, immersive, onToggle, onSeek, onFull, onStop } = props;
  const t = useMessages();
  const playLabel = state.ended ? t('common:replay') : state.paused ? t('common:play') : t('common:pause');
  return <div className="controls" ref={toolbar}>
    <button aria-label={playLabel} aria-keyshortcuts="Space K MediaPlayPause" onClick={onToggle}><Icon name={state.paused || state.ended ? 'play' : 'pause'} /></button>
    <span className="time">{formatPlaybackTime(state.time)}</span>
    <SeekBar state={state} mediaId={mediaId} video={video} chapters={chapters} timelinePreview={timelinePreview} cuePreview={cuePreview} onSeek={onSeek} />
    <span className="time">{formatPlaybackTime(state.duration > 0 ? state.duration : NaN)}</span>
    <button aria-keyshortcuts="F" aria-label={immersive ? t('player:exitImmersive') : t('player:enterImmersive')} onClick={onFull}><Icon name="expand" /></button>
    <button aria-label={t('player:stop')} aria-keyshortcuts="MediaStop" onClick={onStop}><Icon name="close" /></button>
  </div>;
}
