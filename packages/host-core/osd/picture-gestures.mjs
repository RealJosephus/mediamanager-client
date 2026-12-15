import { formatPlaybackTime, holdDelay, skipSeconds, swipeSeconds } from './controls.mjs';

const clamp = (value, max) => Math.min(max, Math.max(0, value));
const tapWindow = 260;

/**
 * The app and isolated documents use the same pointer state machine. Only
 * the adapter knows about a decoder, a hardware volume control or a DOM video.
 * @param {HTMLElement} surface
 * @param {{
 *   accepts(event: Event): boolean, blocked(): boolean, visible(): boolean,
 *   wake(): void, hide(): void, toggle(): void, fullscreen(): void,
 *   position(): number, duration(): number, immersive(): boolean,
 *   seek(seconds: number, origin: number): void, step(seconds: number): void, clearStep(): void,
 *   hold(): (() => void) | undefined, readLevel(kind: 'volume'|'brightness'): number | undefined,
 *   level(kind: 'volume'|'brightness', value: number): void, endLevel(): void,
 *   swipe(value?: {seconds:number,cancel:boolean,zone:number}): void, hint(text: string): void,
 *   isolated?: boolean
 * }} controls
 * @param {AbortSignal} signal
 */
export function pictureGestures(surface, controls, signal) {
  let down, last, timer, hold, mouseTimer, mouseStart, suppressUntil = 0;
  const on = (target, type, listener, capture = false) => target.addEventListener(type, listener, { signal, capture });
  function clearTap() {
    clearTimeout(timer);
    last = undefined;
  }
  function cancel() {
    clearTap();
    clearTimeout(hold);
    clearTimeout(mouseTimer);
    mouseStart = undefined;
    controls.clearStep();
    const touch = down;
    down = undefined;
    touch?.release?.();
    controls.swipe();
    controls.endLevel();
    controls.hint('');
    if (touch && surface.hasPointerCapture(touch.id)) surface.releasePointerCapture(touch.id);
  }
  function tap(event, box) {
    const { clientX: x, clientY: y, pointerType } = event;
    const time = performance.now(), zone = clamp(Math.floor((x - box.left) * 3 / box.width), 2);
    const previous = last;
    clearTap();
    if (previous && time - previous.time <= tapWindow && previous.zone === zone && previous.pointerType === pointerType &&
        Math.hypot(previous.x - x, previous.y - y) <= 32) {
      controls.wake();
      if (zone === 1) controls.toggle();
      else if (controls.duration() > 0) {
        controls.step(zone === 0 ? -skipSeconds : skipSeconds);
        last = { time, x, y, zone, pointerType };
      }
      return;
    }
    const visible = controls.visible();
    if (!visible) controls.wake();
    last = { time, x, y, zone, pointerType };
    timer = setTimeout(() => {
      last = undefined;
      if (visible && !down && !controls.blocked()) controls.hide();
    }, tapWindow);
  }
  function nearEdge(x, y) {
    const style = getComputedStyle(document.documentElement);
    const limit = side => Math.max(20, parseFloat(style.getPropertyValue('--live-inset-' + side)) || 0);
    return x < limit('left') || x > innerWidth - limit('right') || y < limit('top') || y > innerHeight - limit('bottom');
  }
  on(window, 'pointerdown', event => {
    suppressUntil = 0;
    clearTimeout(mouseTimer);
    mouseStart = undefined;
    if (down && down.id !== event.pointerId) cancel();
    else if (!controls.accepts(event)) {
      clearTap();
      if (!event.composedPath().some(el => el instanceof Element && el.matches('.transport-skip'))) controls.clearStep();
    }
  }, true);
  on(surface, 'pointerdown', event => {
    if (event.button !== 0 || !event.isPrimary || down || !controls.accepts(event)) return;
    if (controls.blocked()) { controls.wake(); return; }
    const x = event.clientX, y = event.clientY, mouse = event.pointerType === 'mouse';
    if (mouse) {
      mouseStart = { x, y };
      if (!controls.isolated) return;
    } else if (nearEdge(x, y)) return;
    const box = surface.getBoundingClientRect();
    if (!box.width || !box.height) return;
    event.preventDefault();
    if (controls.isolated) event.stopPropagation();
    surface.setPointerCapture(event.pointerId);
    down = { id: event.pointerId, x, y, box, origin: controls.position(),
      volume: controls.readLevel('volume'), brightness: controls.readLevel('brightness') };
    hold = setTimeout(() => {
      if (!down || down.moved || document.hidden || controls.blocked()) return;
      down.release = controls.hold();
      if (down.release) { clearTap(); controls.hint(''); }
    }, holdDelay);
  });
  function move(event) {
    const touch = down;
    if (!touch) { if (controls.isolated && event.pointerType === 'mouse') controls.wake(); return; }
    if (event.pointerId !== touch.id || touch.release) return;
    const { x, y, box, origin } = touch;
    const dx = event.clientX - x, dy = y - event.clientY;
    const distance = Math.hypot(dx, dy);
    if (distance > 8) { clearTimeout(hold); clearTap(); touch.moved = true; }
    if (!touch.axis) {
      if (distance <= 12) return;
      if (Math.abs(dx) > Math.abs(dy) * 1.5) touch.axis = 'time';
      else if (event.pointerType !== 'mouse' && Math.abs(dy) > Math.abs(dx) * 1.5) {
        touch.axis = x < box.left + box.width / 2 ? 'brightness' : 'volume';
      } else return;
      controls.clearStep();
    }
    if (touch.axis === 'time') {
      const duration = controls.duration();
      if (!(duration > 0) || !Number.isFinite(origin)) return;
      const direction = getComputedStyle(surface).direction === 'rtl' ? -1 : 1;
      const delta = swipeSeconds(direction * dx / box.width, duration, controls.immersive());
      if (!touch.seek) controls.wake();
      const seconds = clamp(origin + delta, duration);
      const zone = Math.min(132, Math.max(56, box.height * .28), (y - box.top) * .75);
      const cancel = event.clientY <= box.top + zone;
      touch.seek = { seconds, cancel, zone };
      controls.swipe(touch.seek);
      if (cancel) { controls.hint(''); return; }
      const change = Math.round(seconds - origin);
      controls.hint((change < 0 ? '−' : '+') + formatPlaybackTime(Math.abs(change)) + '  ·  ' +
        formatPlaybackTime(seconds) + ' / ' + formatPlaybackTime(duration));
    } else {
      const base = touch[touch.axis];
      if (base === undefined) return;
      controls.hint('');
      controls.level(touch.axis, Math.round(clamp(base + 200 * dy / box.height, 100)));
    }
  }
  on(surface, 'pointermove', move);
  on(surface, 'pointerup', event => {
    const touch = down;
    if (!touch || event.pointerId !== touch.id) return;
    event.preventDefault();
    if (controls.isolated) event.stopPropagation();
    move(event);
    clearTimeout(hold);
    down = undefined;
    controls.endLevel();
    if (event.pointerType !== 'mouse') suppressUntil = performance.now() + 550;
    if (touch.release || touch.moved) {
      mouseStart = undefined;
      touch.release?.();
      if (touch.seek) {
        controls.swipe();
        controls.wake();
        if (!touch.seek.cancel && controls.duration() > 0) controls.seek(touch.seek.seconds, touch.origin);
      }
      controls.hint('');
    } else if (event.pointerType !== 'mouse') tap(event, touch.box);
  });
  for (const type of ['pointercancel', 'lostpointercapture']) on(surface, type, event => {
    if (down?.id === event.pointerId) cancel();
  });
  on(surface, 'contextmenu', event => {
    if ((controls.isolated || down) && controls.accepts(event)) event.preventDefault();
  });
  on(surface, 'click', event => {
    if (controls.isolated) { event.preventDefault(); event.stopPropagation(); }
    if (event.detail && performance.now() < suppressUntil) {
      event.preventDefault(); event.stopImmediatePropagation(); return;
    }
    if (event.detail !== 1 || !mouseStart || !controls.accepts(event) ||
      Math.hypot(event.clientX - mouseStart.x, event.clientY - mouseStart.y) > 6) return;
    mouseTimer = setTimeout(() => { if (!controls.blocked()) controls.toggle(); }, 300);
  }, true);
  on(surface, 'dblclick', event => {
    if (!mouseStart || event.button || !controls.accepts(event) || performance.now() < suppressUntil || controls.blocked()) return;
    event.preventDefault();
    if (controls.isolated) event.stopPropagation();
    clearTimeout(mouseTimer);
    mouseStart = undefined;
    controls.fullscreen();
  });
  on(window, 'blur', cancel);
  on(window, 'pagehide', cancel);
  on(document, 'visibilitychange', cancel);
  signal.addEventListener('abort', cancel, { once: true });
  return { cancel, active: () => !!down };
}
