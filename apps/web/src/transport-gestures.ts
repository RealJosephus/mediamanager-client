import { useBackAction } from '@mediamanager/app-state/back-stack';
import { formatPlaybackTime } from '@mediamanager/i18n';
import { useLayoutEffect, useMemo, useRef, useState, type RefObject } from 'react';
import type { TransportProps } from './transport';
import { brightnessControl } from './window-appearance';
import { skipSeconds, swipeSeconds } from '@mediamanager/plugin-sdk/player-osd';

interface Touch {
  id: number;
  x: number;
  y: number;
  bounds: DOMRect;
  origin: number;
  volume?: number;
  brightness?: number;
  moved?: boolean;
  axis?: 'horizontal' | 'brightness' | 'volume';
  seek?: { seconds: number; cancel: boolean; zone: number };
  release?: () => void;
}

const valid = ({ state }: TransportProps) => state.seekable !== false && Number.isFinite(state.duration) &&
  state.duration > 0 && Number.isFinite(state.time);
const clamp = (n: number, max: number) => Math.min(max, Math.max(0, n));
function zoneAt(x: number, box: DOMRect) {
  return clamp(Math.floor((x - box.left) * 3 / box.width), 2);
}

function picture(stage: HTMLElement, event: Event) {
  if (stage.closest('[hidden], [inert]') || document.hidden) return false;
  const target = event.target;
  return target === stage || target instanceof Element && target.closest('.surface')?.parentElement === stage;
}

export function useTransportGestures(toolbar: RefObject<HTMLDivElement | null>, props: TransportProps) {
  const latest = useRef(props);
  const [level, setLevel] = useState<{ kind: 'volume' | 'brightness'; value: number; active: boolean }>();
  const [locked, setLocked] = useState(false);
  const [hint, setHint] = useState('');
  const [swipe, setSwipe] = useState<Touch['seek']>();
  const [pictureLight, setPictureLight] = useState(100);
  const skipButton = useRef<((seconds: number) => void) | null>(null);
  const source = props.mediaId ?? props.video;
  const unlock = () => { setLocked(false); latest.current.wake(); };
  useBackAction('drawer', locked ? unlock : undefined);
  useLayoutEffect(() => { latest.current = props; });
  useLayoutEffect(() => { setLocked(false); setPictureLight(100); }, [source]);
  const light = useRef(100);
  useLayoutEffect(() => { light.current = pictureLight; }, [pictureLight]);
  const brightness = useMemo(() => brightnessControl(), [source]);
  useLayoutEffect(() => () => brightness.release(), [brightness]);
  useLayoutEffect(() => {
    const stage = toolbar.current?.parentElement;
    if (!stage) return;
    stage.toggleAttribute('data-controls-locked', locked);
    if (locked) return () => stage.removeAttribute('data-controls-locked');
    const events = new AbortController();
    const { signal } = events;
    let down: Touch | undefined;
    let last: { x: number; y: number; time: number; zone: number } | undefined;
    let step: { at: number; target: number; expires: number; total: number } | undefined;
    let tapTimer = 0, holdTimer = 0, hintTimer = 0, suppressUntil = 0;
    let mouseTimer = 0, mouseStart: { x: number; y: number } | undefined;
    function feedback(value: string, duration = 0) {
      window.clearTimeout(hintTimer);
      setHint(value);
      if (duration) hintTimer = window.setTimeout(() => setHint(''), duration);
    }
    function clearTap() {
      window.clearTimeout(tapTimer);
      last = undefined;
    }
    function hideLevel() {
      setLevel(previous => previous?.active ? { ...previous, active: false } : previous);
    }
    function cancel() {
      clearTap();
      window.clearTimeout(mouseTimer);
      mouseStart = undefined;
      window.clearTimeout(holdTimer);
      step = undefined;
      const touch = down;
      down = undefined;
      setSwipe(undefined);
      touch?.release?.();
      hideLevel();
      if (touch && stage!.hasPointerCapture(touch.id)) stage!.releasePointerCapture(touch.id);
      feedback('');
    }
    function skip(seconds: number) {
      const current = latest.current;
      if (!valid(current) || !seconds) return;
      const { time, duration } = current.state, now = performance.now();
      const previous = step && now < step.expires &&
        (Math.abs(time - step.at) < 1 || Math.abs(time - step.target) < .1) ? step : undefined;
      const base = previous?.target ?? time;
      const target = clamp(base + seconds, duration);
      const total = (previous && Math.sign(previous.total) === Math.sign(seconds) ? previous.total : 0) + target - base;
      step = { at: time, target, total, expires: now + 1000 };
      feedback((total < 0 ? '−' : '+') + formatPlaybackTime(Math.round(Math.abs(total))), 1000);
      if (target === base) return;
      current.onSeek(target);
      if (target < base) current.onSkipBack?.(base - target);
    }
    skipButton.current = skip;
    function tap(event: PointerEvent, box: DOMRect) {
      const { clientX: x, clientY: y } = event;
      const now = performance.now(), zone = zoneAt(x, box);
      const current = latest.current;
      if (last && last.zone === zone && now - last.time <= 260 && Math.hypot(last.x - x, last.y - y) <= 32) {
        clearTap();
        current.wake();
        if (zone === 1) current.onToggle();
        else {
          skip(zone === 0 ? -skipSeconds : skipSeconds);
          if (valid(current)) last = { x, y, time: now, zone };
        }
        return;
      }
      clearTap();
      const visible = !stage!.classList.contains('inactive');
      if (!visible) current.wake();
      last = { x, y, time: now, zone };
      tapTimer = window.setTimeout(() => {
        last = undefined;
        if (visible && !down && !stage!.querySelector('[data-player-drawer=open], dialog[open]')) latest.current.hide();
      }, 260);
    }
    function edge(x: number, y: number) {
      const style = getComputedStyle(document.documentElement);
      const limit = (side: string) => Math.max(20, parseFloat(style.getPropertyValue('--live-inset-' + side)) || 0);
      return x < limit('left') || x > innerWidth - limit('right') || y < limit('top') || y > innerHeight - limit('bottom');
    }
    window.addEventListener('pointerdown', event => {
      // Only suppress the compatibility click from the last touch. A real
      // second press, even immediately on a newly visible button, is valid.
      suppressUntil = 0;
      window.clearTimeout(mouseTimer);
      mouseStart = undefined;
      if (down && down.id !== event.pointerId) cancel();
      else if (!picture(stage, event)) {
        clearTap();
        if (!(event.target instanceof Element && event.target.closest('.transport-skip'))) step = undefined;
      }
    }, { capture: true, signal });
    stage.addEventListener('pointerdown', event => {
      if (event.pointerType === 'mouse' || event.button !== 0 || !event.isPrimary || down || !picture(stage, event)) return;
      const x = event.clientX, y = event.clientY;
      if (edge(x, y)) return;
      const current = latest.current, levels = current.levels?.read();
      const bounds = stage.getBoundingClientRect();
      if (!bounds.width || !bounds.height) return;
      event.preventDefault();
      stage.setPointerCapture(event.pointerId);
      down = { id: event.pointerId, x, y, bounds, origin: current.state.time,
        volume: levels?.volume === undefined ? undefined : levels.muted ? 0 : levels.volume, brightness: brightness.read() ?? light.current };
      holdTimer = window.setTimeout(() => {
        const { state, levels } = latest.current;
        if (!down || down.moved || state.paused || state.ended || document.hidden) return;
        down.release = levels?.hold();
        if (down.release) { clearTap(); feedback(''); }
      }, 400);
    }, { signal });
    function move(event: PointerEvent) {
      const touch = down;
      if (!touch || event.pointerId !== touch.id || touch.release) return;
      const dx = event.clientX - touch.x, dy = touch.y - event.clientY;
      const distance = Math.hypot(dx, dy);
      if (distance > 8) { window.clearTimeout(holdTimer); clearTap(); touch.moved = true; }
      if (!touch.axis) {
        if (distance <= 12) return;
        if (Math.abs(dx) > Math.abs(dy) * 1.5) touch.axis = 'horizontal';
        else if (Math.abs(dy) > Math.abs(dx) * 1.5) {
          touch.axis = touch.x < touch.bounds.left + touch.bounds.width / 2 ? 'brightness' : 'volume';
        } else return;
        step = undefined;
      }
      const current = latest.current;
      if (touch.axis === 'horizontal') {
        if (!valid(current) || !Number.isFinite(touch.origin)) return;
        const { duration } = current.state;
        const direction = getComputedStyle(stage!).direction === 'rtl' ? -1 : 1;
        const delta = swipeSeconds(direction * dx / touch.bounds.width, duration, current.immersive);
        if (!touch.seek) current.wake();
        const seconds = clamp(touch.origin + delta, duration);
        // Keep the cancel strip above the finger, even on a short inline player.
        const zone = Math.min(132, Math.max(56, touch.bounds.height * .28), (touch.y - touch.bounds.top) * .75);
        const cancel = event.clientY <= touch.bounds.top + zone;
        touch.seek = { seconds, cancel, zone };
        setSwipe(touch.seek);
        if (cancel) { feedback(''); return; }
        const change = Math.round(seconds - touch.origin);
        feedback((change < 0 ? '−' : '+') + formatPlaybackTime(Math.abs(change)) + '  ·  ' +
          formatPlaybackTime(seconds) + ' / ' + formatPlaybackTime(duration));
      } else {
        const base = touch[touch.axis];
        if (base === undefined) return;
        const next = Math.round(clamp(base + 200 * dy / touch.bounds.height, 100));
        if (touch.axis === 'brightness' && brightness.read() === undefined) setPictureLight(next);
        else if (touch.axis === 'brightness') brightness.write(next);
        else void current.levels?.volume(next);
        feedback('');
        setLevel({ kind: touch.axis, value: next, active: true });
      }
    }
    stage.addEventListener('pointermove', move, { signal });
    stage.addEventListener('pointerup', event => {
      const touch = down;
      if (!touch || event.pointerId !== touch.id) return;
      event.preventDefault();
      move(event);
      window.clearTimeout(holdTimer);
      suppressUntil = performance.now() + 550;
      down = undefined;
      hideLevel();
      if (touch.release) { touch.release(); feedback(''); }
      else if (touch.moved) {
        if (touch.seek) {
          setSwipe(undefined);
          latest.current.wake();
          const { seconds, cancel } = touch.seek;
          if (!cancel && valid(latest.current)) {
            latest.current.onSeek(seconds);
            if (seconds < touch.origin) latest.current.onSkipBack?.(touch.origin - seconds);
          }
        }
        feedback('');
      } else tap(event, touch.bounds);
    }, { signal });
    for (const name of ['pointercancel', 'lostpointercapture'] as const) {
      stage.addEventListener(name, event => { if (down?.id === event.pointerId) cancel(); }, { signal });
    }
    stage.addEventListener('contextmenu', event => { if (down && picture(stage, event)) event.preventDefault(); }, { signal });
    stage.addEventListener('click', event => {
      // Hit testing for the synthesized click can happen after wake-up has
      // already made the control beneath this finger interactive.
      if (event.detail !== 0 && performance.now() < suppressUntil) {
        event.preventDefault();
        event.stopImmediatePropagation();
      }
    }, { capture: true, signal });
    stage.addEventListener('pointerdown', event => {
      if (event.pointerType === 'mouse' && event.isPrimary && !event.button && picture(stage, event))
        mouseStart = { x: event.clientX, y: event.clientY };
    }, { signal });
    stage.addEventListener('click', event => {
      if (event.detail !== 1 || !mouseStart || !picture(stage, event) ||
        Math.hypot(event.clientX - mouseStart.x, event.clientY - mouseStart.y) > 6) return;
      mouseTimer = window.setTimeout(() => latest.current.onToggle(), 300);
    }, { signal });
    stage.addEventListener('dblclick', event => {
      if (!mouseStart || event.button || !picture(stage, event) || performance.now() < suppressUntil) return;
      event.preventDefault();
      window.clearTimeout(mouseTimer);
      mouseStart = undefined;
      latest.current.onFull();
    }, { signal });
    window.addEventListener('blur', cancel, { signal });
    window.addEventListener('pagehide', cancel, { signal });
    document.addEventListener('visibilitychange', cancel, { signal });
    return () => { skipButton.current = null; events.abort(); cancel(); };
  }, [toolbar, source, props.levels, locked, brightness]);
  return { locked, lock: () => setLocked(true), unlock, hint, swipe, level, pictureLight, skip: (seconds: number) => skipButton.current?.(seconds) };
}
