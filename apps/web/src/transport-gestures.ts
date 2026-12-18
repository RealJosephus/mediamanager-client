import { useBackAction } from '@mediamanager/app-state/back-stack';
import { canSeekMedia } from '@mediamanager/app-state/player-controls';
import { pictureGestures } from '@mediamanager/host-core/picture-gestures';
import { useLayoutEffect, useRef, useState, type ChangeEvent, type PointerEvent, type RefObject } from 'react';
import type { CorePlayerProps } from './core-player';
import { skipFeedback, skipSteps, skipTarget } from '@mediamanager/host-core/player-osd';

type SeekPointer = PointerEvent<HTMLInputElement>;

// WebKit can emit pointermove when a menu moves under a resting cursor.
// movementX/Y can be zero on real mouse input too, so compare viewport coordinates.
const stationaryMoves = new WeakSet<Event>();
export function isStationaryPointer(event: Event) { return stationaryMoves.has(event); }

export function trackPointerActivity(target: EventTarget, active?: () => void) {
  let x: number | undefined, y: number | undefined;
  function observe(event: Event) {
    const pointer = event as globalThis.PointerEvent;
    if (pointer.pointerType === 'mouse') {
      if (event.type === 'pointermove' && pointer.clientX === x && pointer.clientY === y) {
        stationaryMoves.add(event);
        return;
      }
      x = pointer.clientX;
      y = pointer.clientY;
    } else if (event.type !== 'pointerdown') return;
    active?.();
  }
  target.addEventListener('pointerdown', observe, true);
  target.addEventListener('pointermove', observe, true);
  return () => {
    target.removeEventListener('pointerdown', observe, true);
    target.removeEventListener('pointermove', observe, true);
  };
}

export function seekPosition(event: SeekPointer, duration: number) {
  const bounds = event.currentTarget.getBoundingClientRect();
  const view = window.visualViewport;
  const top = view?.offsetTop ?? 0, bottom = top + (view?.height ?? window.innerHeight);
  if (!bounds.width || event.clientY <= top || event.clientY >= bottom) return;
  const x = Math.max(0, Math.min(1, (event.clientX - bounds.left) / bounds.width));
  return (getComputedStyle(event.currentTarget).direction === 'rtl' ? 1 - x : x) * duration;
}

/** A committed seek may load an entire chapter or start a fresh transcode. */
export function useSeekRange(current: number, max: number, seek?: (position: number) => void) {
  const [preview, setPreview] = useState<number>();
  const pointer = useRef<number | undefined>(undefined);
  const value = Math.min(max || current, preview ?? current);
  function cancel(event: SeekPointer) {
    if (pointer.current !== event.pointerId) return;
    pointer.current = undefined;
    setPreview(undefined);
  }
  const range = {
    min: 0, max, value,
    onChange(event: ChangeEvent<HTMLInputElement>) {
      if (pointer.current === undefined) seek?.(event.currentTarget.valueAsNumber);
    },
    onPointerDown(event: SeekPointer) {
      if (!event.isPrimary || event.button !== 0 || pointer.current !== undefined) return;
      event.preventDefault();
      event.currentTarget.setPointerCapture(event.pointerId);
      pointer.current = event.pointerId;
      setPreview(seekPosition(event, max));
    },
    onPointerMove(event: SeekPointer) {
      if (pointer.current === event.pointerId) setPreview(seekPosition(event, max));
    },
    onPointerUp(event: SeekPointer) {
      if (pointer.current !== event.pointerId) return;
      cancel(event);
      const target = seekPosition(event, max);
      if (target !== undefined) seek?.(target);
    },
    onLostPointerCapture: cancel, onPointerCancel: cancel,
  };
  return { range, position: value, dragging: preview !== undefined };
}

const valid = ({ state }: CorePlayerProps) => canSeekMedia(state) && Number.isFinite(state.time);
function picture(stage: HTMLElement, event: Event) {
  if (stage.closest('[hidden], [inert]') || document.hidden) return false;
  const target = event.target;
  return target === stage || target instanceof Element && target.closest('.surface')?.parentElement === stage;
}

export function useTransportGestures(toolbar: RefObject<HTMLDivElement | null>, props: CorePlayerProps) {
  const latest = useRef(props);
  const [level, setLevel] = useState<{ kind: 'volume' | 'brightness'; value: number; active: boolean }>();
  const [locked, setLocked] = useState(false);
  const [hint, setHint] = useState('');
  const [swipe, setSwipe] = useState<{ seconds: number; cancel: boolean; zone: number }>();
  const [pictureLight, setPictureLight] = useState(100);
  const skipButton = useRef<((seconds: number) => void) | null>(null);
  const source = props.mediaId ?? props.video;
  const unlock = () => { setLocked(false); latest.current.wake(); };
  const { embedded, brightness } = props;
  useBackAction('drawer', !embedded && locked ? unlock : undefined);
  useLayoutEffect(() => { latest.current = props; });
  useLayoutEffect(() => { setLocked(false); setPictureLight(100); }, [source]);
  const light = useRef(100);
  useLayoutEffect(() => { light.current = pictureLight; }, [pictureLight]);
  useLayoutEffect(() => {
    const stage = toolbar.current?.closest<HTMLElement>('.stage, .native-stage');
    if (!stage) return;
    stage.toggleAttribute('data-controls-locked', locked);
    embedded?.lock(locked ? unlock : undefined);
    if (locked) {
      const reveal = () => latest.current.wake();
      stage.addEventListener('pointerdown', reveal);
      return () => {
        stage.removeEventListener('pointerdown', reveal);
        stage.removeAttribute('data-controls-locked');
      };
    }
    const events = new AbortController();
    const { signal } = events;
    let step: ReturnType<typeof skipTarget> | undefined;
    let hintTimer = 0;
    function feedback(value: string, duration = 0) {
      window.clearTimeout(hintTimer);
      setHint(value);
      if (duration) hintTimer = window.setTimeout(() => setHint(''), duration);
    }
    function hideLevel() {
      setLevel(previous => previous?.active ? { ...previous, active: false } : previous);
    }
    function skip(seconds: number) {
      const current = latest.current;
      if (!valid(current) || !seconds) return;
      const { time, duration } = current.state, now = performance.now();
      const next = skipTarget(step, time, duration, seconds, now);
      const { base, target } = next;
      step = next;
      feedback(skipFeedback(next.total), 1000);
      if (target === base) return;
      current.onSeek(target);
      if (target < base) current.onSkipBack?.(base - target);
    }
    skipButton.current = skip;
    pictureGestures(embedded?.surface ?? stage, {
      isolated: !!embedded,
      accepts: event => embedded ? event.composedPath().includes(embedded.surface) : picture(stage, event),
      blocked: () => !!embedded?.busy() || !!stage.querySelector('[data-player-drawer=open], dialog[open]'),
      visible: () => !stage.classList.contains('inactive') && !stage.hasAttribute('data-idle'),
      wake: () => latest.current.wake(),
      hide: () => latest.current.hide(),
      toggle: () => latest.current.onToggle(),
      fullscreen: () => latest.current.onFull(),
      position: () => latest.current.state.time,
      duration: () => valid(latest.current) ? latest.current.state.duration : 0,
      immersive: () => latest.current.immersive,
      seek(seconds, origin) {
        latest.current.onSeek(seconds);
        if (seconds < origin) latest.current.onSkipBack?.(origin - seconds);
      },
      step(forward) {
        const steps = skipSteps(latest.current.settings);
        skip(forward ? steps.forward : -steps.back);
      },
      clearStep: () => { step = undefined; },
      hold() {
        const { state, levels, liveLabel } = latest.current;
        if (!liveLabel && !state.paused && !state.ended) return levels?.hold();
      },
      readLevel(kind) {
        if (kind === 'brightness') return brightness?.read() ?? light.current;
        const levels = latest.current.levels?.read();
        return levels?.volume === undefined ? undefined : levels.muted ? 0 : levels.volume;
      },
      level(kind, value) {
        if (kind === 'volume') void latest.current.levels?.volume(value);
        else if (!brightness || brightness.read() === undefined) setPictureLight(value);
        else brightness.write(value);
        setLevel({ kind, value, active: true });
      },
      endLevel: hideLevel, hint: feedback, swipe: setSwipe,
    }, signal);
    return () => { skipButton.current = null; events.abort(); };
  }, [toolbar, source, props.levels, locked, brightness, embedded]);
  return { locked, lock: () => setLocked(true), unlock, hint, swipe, level, pictureLight, skip: (seconds: number) => skipButton.current?.(seconds) };
}
