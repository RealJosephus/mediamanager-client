import { chapterTitleAt, timelineChapters, useTimelineSheets, useNativePreview, type NativePreviewSource, type TimelineFrame } from '@mediamanager/app-state/timeline';
import type { PadAction } from '@mediamanager/app-state/gamepad';
import { formatPlaybackTime } from '@mediamanager/host-core/player-osd';
import type { useMessages } from '@mediamanager/i18n/react';
import type { PlaybackChapter } from '@mediamanager/libmedia-custom/chapters';
import type { watchMatroskaPreviews, MatroskaPreviewSource } from '@mediamanager/libmedia-custom/matroska-preview';
import type { SourcePlaybackSettings, SourceTimelinePreview } from '@mediamanager/plugin-sdk';
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ComponentPropsWithRef, type ComponentType, type CSSProperties, type KeyboardEvent as ReactKeyboardEvent, type PointerEvent } from 'react';
import { durationDisplay, skipSteps } from '@mediamanager/host-core/player-osd';
import { seekPosition } from './transport-gestures';
import { watchPlayedFrames } from './played-frames';

type SheetImage = ComponentType<ComponentPropsWithRef<'img'>>;

export interface TimelineProps {
  settings?: SourcePlaybackSettings;
  state: { time: number; duration: number; seekable?: boolean };
  mediaId?: string | number;
  video?: HTMLVideoElement;
  chapters?: readonly PlaybackChapter[];
  timelinePreview?: SourceTimelinePreview;
  /** Only the enclosing application can supply a reader for a library sheet. */
  sheetImage?: SheetImage;
  cuePreview?: MatroskaPreviewSource;
  nativePreview?: NativePreviewSource;
  previewLoader?: typeof watchMatroskaPreviews;
  bufferedUntil?: number;
  liveLabel?: string;
  hidePreviews?: boolean;
  onSeek(seconds: number): void;
  onSkipBack?(seconds: number): void;
}

type Source = TimelineProps['mediaId'] | HTMLVideoElement;
type Preview = { source: Source; seconds: number; x: number; url?: string; touch: boolean; dragging: boolean };

export function seekTarget(key: string, base: number, duration: number, chapters: TimelineProps['chapters'],
  rtl: boolean, shift: boolean, settings?: SourcePlaybackSettings) {
  let seconds: number;
  switch (key) {
    case 'home': return 0;
    case 'end': return duration;
    case 'pageup': case 'pagedown': case 'mediatracknext': case 'mediatrackprevious': {
      const forward = key === 'pageup' || key === 'mediatracknext';
      if (!chapters?.length) seconds = base + (forward ? 30 : -30);
      else if (forward) seconds = chapters.find(chapter => chapter.start > base)?.start ?? duration;
      else {
        seconds = 0;
        for (let i = chapters.length - 1; i >= 0; i--) {
          if (chapters[i]!.start < base) { seconds = chapters[i]!.start; break; }
        }
      }
      break;
    }
    case 'j': case 'l': case 'arrowright': case 'arrowleft': {
      const arrow = key.startsWith('arrow');
      const forward = arrow ? (key === 'arrowright') !== rtl : key === 'l';
      const step = skipSteps(settings)[forward ? 'forward' : 'back'];
      seconds = base + (forward ? 1 : -1) * (arrow && shift ? 3 : step);
      break;
    }
    default:
      if (!/^[0-9]$/.test(key)) return;
      seconds = duration * Number(key) / 10;
  }
  return Math.max(0, Math.min(duration, seconds));
}

/** Sliders share physical direction, chapter steps and rapid-key accumulation while a seek is in flight. */
export function useSeekKeyboard(current: number, duration: number, chapters: TimelineProps['chapters'],
  t: ReturnType<typeof useMessages>, source?: Source, settings?: SourcePlaybackSettings) {
  const request = useRef<{ source: Source; from: number; to: number; until: number }>(undefined);
  return {
    shortcuts: {
      'aria-keyshortcuts': 'Home End PageUp PageDown ArrowLeft ArrowRight Shift+ArrowLeft Shift+ArrowRight J L',
      'aria-description': t(chapters?.length ? 'player:seekChapterKeys' : 'player:seekTimeKeys'),
    },
    reset() { request.current = undefined; },
    target(event: ReactKeyboardEvent<HTMLInputElement>) {
      if (event.nativeEvent.isComposing || event.altKey || event.ctrlKey || event.metaKey) return;
      const previous = request.current, now = performance.now();
      const base = previous && previous.source === source && previous.until > now &&
        (Math.abs(current - previous.from) < 1 || Math.abs(current - previous.to) < 0.1) ? previous.to : current;
      const key = event.key.toLowerCase();
      const next = key === 'arrowup' || key === 'arrowdown' ? Math.min(duration, Math.max(0, base + (key === 'arrowup' ? 5 : -5))) :
        seekTarget(key, base, duration, chapters, getComputedStyle(event.currentTarget).direction === 'rtl', event.shiftKey, settings);
      if (next === undefined) return;
      event.preventDefault();
      request.current = { source, from: current, to: next, until: now + 1000 };
      return { next, base, key };
    },
  };
}

function buffered(video: HTMLVideoElement | undefined, seconds: number) {
  const ranges = video?.buffered;
  for (let i = 0; ranges && i < ranges.length; i++) {
    if (ranges.start(i) <= seconds && seconds < ranges.end(i)) return true;
  }
  return false;
}

function Thumbnail({ tile, eager, sheets, Image }: {
  tile: TimelineFrame; eager: boolean; sheets: ReturnType<typeof useTimelineSheets>; Image: SheetImage;
}) {
  const [target, setTarget] = useState<string>();
  const [loaded, setLoaded] = useState<string>();
  const { url, columns, rows, column, row, aspectRatio } = tile;
  const image = useRef<HTMLImageElement>(null);
  useEffect(() => {
    if (sheets.cached(url) || eager) { setTarget(url); return; }
    const timer = setTimeout(() => setTarget(url), 220);
    return () => clearTimeout(timer);
  }, [url, eager, sheets]);
  const active = target === url;
  useEffect(() => {
    if (!active || loaded === url) return;
    const element = image.current;
    const timer = setTimeout(() => {
      if (element?.complete && element.naturalWidth) return;
      sheets.settle(url, false);
    }, 800);
    return () => clearTimeout(timer);
  }, [active, url, loaded, sheets]);
  if (!active) return null;
  const ratio = aspectRatio > 0 && Number.isFinite(aspectRatio) ? aspectRatio : 16 / 9;
  return <span className="seek-preview-frame" hidden={loaded !== url}>
    <span className="seek-preview-tile" style={{ aspectRatio: ratio, width: Math.min(1, ratio * 9 / 16) * 100 + '%' }}>
      <Image key={url} ref={image} crossOrigin="anonymous" src={url} alt="" referrerPolicy="no-referrer"
        onLoad={() => {
          sheets.settle(url, true);
          setLoaded(url);
        }}
        onError={() => sheets.settle(url, false)}
        style={{ width: columns * 100 + '%', height: rows * 100 + '%', left: -column * 100 + '%', top: -row * 100 + '%' }} />
    </span>
  </span>;
}

export function useTimelineScrubber({ state, settings, mediaId, video, chapters, timelinePreview, sheetImage, cuePreview, nativePreview, previewLoader,
  hidePreviews, onSeek, onSkipBack, swipeTime, bufferedUntil, liveLabel, t }:
  TimelineProps & { t: ReturnType<typeof useMessages>; swipeTime?: number }) {
  const frames = useRef<ReturnType<typeof watchPlayedFrames> | null>(null);
  const cues = useRef<ReturnType<typeof watchMatroskaPreviews> | undefined>(undefined);
  const source = mediaId ?? video;
  const sheets = useTimelineSheets(hidePreviews || !sheetImage ? undefined : timelinePreview, source);
  const slider = useRef<HTMLInputElement>(null);
  const pending = useRef<number | undefined>(undefined);
  const pointer = useRef<{ id: number; source: Source; input: HTMLInputElement } | null>(null);
  const [preview, setPreview] = useState<Preview>();
  const [total, setTotal] = useState<'hover' | 'pinned'>();
  const duration = Number.isFinite(state.duration) && state.duration > 0 ? state.duration : 0;
  const canSeek = duration > 0 && state.seekable !== false;
  const markers = useMemo(() => hidePreviews ? undefined : timelineChapters(chapters), [chapters, hidePreviews]);
  const chapterMask = useMemo(() => {
    if (!canSeek || !markers || markers.length > 100) return;
    const stops = markers.filter(c => c.start > 0 && c.start < duration).map(c => {
      const position = (c.start / duration * 100).toFixed(3) + '%';
      return '#000 calc(' + position + ' - 2px),transparent calc(' + position + ' - 2px) calc(' + position +
        ' + 2px),#000 calc(' + position + ' + 2px)';
    });
    if (stops.length) return 'linear-gradient(var(--timeline-direction, to right), #000, ' + stops.join(',') + ', #000)';
  }, [canSeek, markers, duration]);
  const current = Number.isFinite(state.time) ? Math.min(duration, Math.max(0, state.time)) : 0;
  const keyboard = useSeekKeyboard(current, duration, chapters, t, source, settings);
  useLayoutEffect(() => setTotal(undefined), [source]);
  useLayoutEffect(() => {
    pending.current = undefined;
    setPreview(undefined);
    keyboard.reset();
    if (!canSeek) return;
    const cache = video && !hidePreviews ? watchPlayedFrames(video, (start, end, url) => {
      setPreview(p => p && p.source === source && p.seconds >= start && p.seconds < end ? { ...p, url } : p);
    }) : null;
    frames.current = cache;
    if (cuePreview && previewLoader && !hidePreviews) {
      cues.current = previewLoader(cuePreview, seconds => !!cache?.at(seconds) || buffered(video, seconds),
        (seconds, url) => setPreview(p => p && p.source === source && p.seconds === seconds && !p.url ? { ...p, url } : p));
    }
    function cancel() {
      pending.current = undefined;
      const drag = pointer.current;
      pointer.current = null;
      if (drag?.input.hasPointerCapture(drag.id)) drag.input.releasePointerCapture(drag.id);
      keyboard.reset();
      cues.current?.cancel();
      setPreview(undefined);
    }
    function another(event: globalThis.PointerEvent) {
      if (pending.current !== undefined) cancel();
      if (pointer.current && pointer.current.id !== event.pointerId) cancel();
    }
    function escape(event: KeyboardEvent) {
      if (event.key !== 'Escape' || !pointer.current && pending.current === undefined) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      cancel();
    }
    window.addEventListener('keydown', escape, true);
    window.addEventListener('pointerdown', another, true);
    window.addEventListener('blur', cancel);
    document.addEventListener('visibilitychange', cancel);
    return () => {
      window.removeEventListener('keydown', escape, true);
      window.removeEventListener('pointerdown', another, true);
      window.removeEventListener('blur', cancel);
      document.removeEventListener('visibilitychange', cancel);
      cancel();
      frames.current = null; cache?.close();
      cues.current?.close(); cues.current = undefined;
    };
  }, [source, video, canSeek, cuePreview, previewLoader, timelinePreview, hidePreviews]);
  const hide = () => { cues.current?.cancel(); setPreview(undefined); };
  function show(input: HTMLInputElement, seconds: number, touch = false, dragging = false) {
    if (!canSeek) return;
    const bounds = input.getBoundingClientRect();
    const parent = input.closest('.timeline-row') ?? input.parentElement;
    const rtl = getComputedStyle(input).direction === 'rtl';
    const x = bounds.left - (parent?.getBoundingClientRect().left ?? 0) + (rtl ? 1 - seconds / duration : seconds / duration) * bounds.width;
    const url = frames.current?.at(seconds);
    setPreview({ source, seconds, x, url, touch, dragging });
  }
  function move(event: PointerEvent<HTMLInputElement>) {
    const drag = pointer.current;
    if (!canSeek || drag && drag.id !== event.pointerId) return;
    if (!drag && (event.pointerType === 'touch' || event.buttons)) return;
    const time = seekPosition(event, duration);
    if (time === undefined) { hide(); return; }
    show(event.currentTarget, time, event.pointerType !== 'mouse', !!drag);
  }
  const visible = swipeTime === undefined && preview && preview.source === source && canSeek ? preview : undefined;
  useLayoutEffect(() => {
    const input = slider.current;
    if (!input) return;
    const gamepad = (event: Event) => {
      if (!canSeek || pointer.current) return;
      const { detail: action } = event as CustomEvent<PadAction>;
      if (action === 'left' || action === 'right') {
        event.preventDefault();
        const forward = (action === 'right') !== (getComputedStyle(input).direction === 'rtl');
        const steps = skipSteps(settings);
        const step = forward ? steps.forward : -steps.back;
        const next = Math.min(duration, Math.max(0, (pending.current ?? current) + step));
        pending.current = next;
        keyboard.reset();
        show(input, next, false, true);
      } else if (pending.current !== undefined && (action === 'accept' || action === 'back')) {
        event.preventDefault();
        const next = pending.current;
        pending.current = undefined;
        hide();
        if (action === 'accept') {
          onSeek(next);
          if (next < current) onSkipBack?.(current - next);
        }
      }
    };
    input.addEventListener('gamepad-action', gamepad);
    return () => input.removeEventListener('gamepad-action', gamepad);
  });
  const display = swipeTime ?? (visible?.dragging ? visible.seconds : current);
  const currentChapter = chapterTitleAt(markers, display);
  const previewChapter = visible && chapterTitleAt(markers, visible.seconds);
  const tile = sheets.frame(visible?.seconds);
  const fallback = hidePreviews || tile || visible?.url ? undefined : visible?.seconds;
  // An unavailable sheet can change the choice while the pointer stays still.
  // Keep the demuxer's hover cancelled for every usable server thumbnail.
  useLayoutEffect(() => {
    const scheduler = cues.current;
    if (!scheduler) return;
    if (fallback === undefined) { scheduler.cancel(); return; }
    const url = scheduler.hover(fallback);
    if (url) setPreview(p => p && p.source === source && p.seconds === fallback && !p.url ? { ...p, url } : p);
  }, [source, fallback, cuePreview, previewLoader]);
  const nativeFrame = useNativePreview(!hidePreviews && !cuePreview ? nativePreview : undefined, fallback);
  const image = visible?.url ?? nativeFrame;
  const times = { position: formatPlaybackTime(display), duration: formatPlaybackTime(duration) };
  const valueText = currentChapter ? t('player:seekChapterPosition', { ...times, chapter: currentChapter }) : t('player:seekPosition', times);
  const progress = canSeek ? display / duration : 0;
  if (!canSeek && liveLabel) return { clock: <span className="time" data-live>{liveLabel}</span>, timeline: null };
  const clock = duration > 0 ? <button type="button" className="time" aria-pressed={total === 'pinned'}
      aria-label={t('player:seekPosition', times)}
      onPointerEnter={event => { if (event.pointerType === 'mouse') setTotal(value => durationDisplay(value, 'enter')); }}
      onPointerLeave={() => setTotal(value => durationDisplay(value, 'leave'))}
      onClick={() => setTotal(value => durationDisplay(value, 'toggle'))}>
      <bdi dir="ltr">{times.position}{total && <span className="time-duration"> / {times.duration}</span>}</bdi>
    </button> : <span className="time" dir="ltr">{formatPlaybackTime(state.time)}</span>;
  const timeline = <>
    <span className="timeline-scrubber" data-dragging={swipeTime !== undefined || visible?.dragging || undefined} data-disabled={!canSeek || undefined}
      style={{ '--ratio': progress, '--percent': progress * 100 + '%',
        '--cached': canSeek && bufferedUntil !== undefined ? Math.min(bufferedUntil / duration, 1) * 100 + '%' : undefined } as CSSProperties}>
      <input ref={slider} aria-label={t('player:seek')} type="range" min="0" max={duration} step="any" value={display} disabled={!canSeek}
        {...canSeek && keyboard.shortcuts}
        aria-valuetext={duration > 0 ? valueText : undefined}
        onKeyDown={event => {
          if (!canSeek || pointer.current) return;
          const target = keyboard.target(event);
          if (!target) return;
          event.currentTarget.removeAttribute('data-pointer-focus');
          if (pending.current !== undefined) { pending.current = undefined; hide(); }
          const { key, base, next } = target;
          show(event.currentTarget, next);
          onSeek(next);
          if (next < base && ['arrowleft', 'arrowright', 'arrowdown', 'j'].includes(key)) onSkipBack?.(base - next);
        }}
        onPointerMove={move}
        onPointerDown={event => {
          if (!canSeek || !event.isPrimary || event.button !== 0 || pointer.current) return;
          event.preventDefault();
          const input = event.currentTarget;
          // Touch adjustment can target the slider even when the finger is on the title above it.
          if (event.pointerType === 'touch') {
            const rect = input.getBoundingClientRect();
            if (event.clientY < rect.top || event.clientY >= rect.bottom) return;
          }
          input.setAttribute('data-pointer-focus', '');
          if (event.pointerType === 'mouse') input.focus({ preventScroll: true });
          input.setPointerCapture(event.pointerId);
          keyboard.reset();
          pointer.current = { id: event.pointerId, source, input };
          move(event);
        }}
        onPointerLeave={() => { if (!pointer.current) hide(); }}
        onPointerCancel={() => { pointer.current = null; hide(); }}
        onLostPointerCapture={event => {
          if (pointer.current?.id === event.pointerId) { pointer.current = null; hide(); }
        }}
        onPointerUp={event => {
          const drag = pointer.current;
          if (!drag || drag.id !== event.pointerId) return;
          pointer.current = null;
          const next = seekPosition(event, duration);
          if (!canSeek || drag.source !== source || next === undefined) { hide(); return; }
          if (event.pointerType === 'mouse') show(event.currentTarget, next);
          else hide();
          onSeek(next);
        }}
        onBlur={event => {
          event.currentTarget.removeAttribute('data-pointer-focus');
          keyboard.reset();
          pending.current = undefined;
          if (!pointer.current) hide();
        }}
        onFocus={event => {
          // A dismissed skip prompt returns focus here. Opening a preview would hide the next prompt.
          if (event.relatedTarget instanceof Element && event.relatedTarget.closest('.skip-media-segment')) return;
          if (event.currentTarget.matches(':focus-visible')) show(event.currentTarget, current);
        }}
        onChange={event => {
          // Native accessibility actions can change a range without any pointer or key event.
          if (pointer.current || !canSeek) return;
          const next = event.currentTarget.valueAsNumber;
          if (Number.isFinite(next) && next !== current) { show(event.currentTarget, next); onSeek(next); }
        }} />
      <span className="timeline-heatmap" aria-hidden="true" hidden={!canSeek || hidePreviews} />
      <span className="timeline-band" aria-hidden="true"><span className="timeline-rail" style={{ maskImage: chapterMask, WebkitMaskImage: chapterMask }} /><span className="timeline-handle" /></span>
    </span>
    {visible && <div className="seek-preview" data-touch={visible.touch || undefined} aria-hidden="true"
      style={{ '--preview-x': visible.x + 'px' } as CSSProperties}>
      {tile && sheetImage ? <Thumbnail key={tile.url} tile={tile} eager={buffered(video, visible.seconds)} sheets={sheets} Image={sheetImage} /> :
        image && !hidePreviews && <span className="seek-preview-frame"><img src={image} alt="" /></span>}
      {previewChapter && <span className="chapter" dir="auto">{previewChapter}</span>}
      <span className="time" dir="ltr">{formatPlaybackTime(visible.seconds)}</span>
    </div>}
  </>;
  return { clock, timeline };
}
