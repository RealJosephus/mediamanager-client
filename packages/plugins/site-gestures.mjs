import { tr } from './page-language.mjs';
import { skipSeconds, swipeSeconds } from '../plugin-sdk/osd/controls.mjs';
const clamp = (n, max = 1) => Math.min(max, Math.max(0, n));

// A pending gesture never changes the playback position. A single release
// commits it, even when both pointer capture and a synthetic click are used.
export function gestures(surface, video, controls, signal) {
  const { toggle, step, seek, wake, hide, hint, clock, fullscreen, back } = controls;
  let down, last, timer, hold, speed, keyHeld, brightness = 1;
  let touched = false;
  function cancelTap() { clearTimeout(timer); last = undefined; }
  function stopHold() {
    clearTimeout(hold);
    if (speed === undefined) return false;
    try { video.playbackRate = speed; } catch {}
    speed = undefined;
    controls.boost(false);
    return true;
  }
  function startHold() {
    if (video.paused || !controls.seekable() || speed !== undefined || controls.locked()) return;
    hold = setTimeout(() => {
      if (video.paused || controls.locked() || !controls.seekable()) return;
      const before = video.playbackRate;
      try {
        const held = Math.min(before * 2, 4);
        video.playbackRate = held;
        if (video.playbackRate === held) { speed = before; hint(''); controls.boost(true); }
      } catch {}
    }, 400);
  }
  function reset() {
    keyHeld = false;
    controls.level();
    down = undefined;
    stopHold();
    cancelTap();
    hint('');
  }
  function tap(event, box) {
    const { clientX: x, clientY: y, pointerType } = event;
    const time = performance.now(), zone = Math.min(2, Math.floor(3 * (x - box.left) / box.width));
    if (last && time - last.time <= 260 && last.zone === zone && last.pointerType === pointerType &&
        Math.hypot(last.x - x, last.y - y) <= 32) {
      cancelTap();
      if (pointerType === 'mouse') fullscreen();
      else if (zone === 1) toggle();
      else if (controls.seekable()) step(zone === 0 ? -skipSeconds : skipSeconds);
      return;
    }
    cancelTap();
    last = { time, x, y, zone, pointerType };
    const visible = controls.visible();
    if (!visible) wake();
    timer = setTimeout(() => {
      last = undefined;
      if (visible && !down) hide();
    }, 260);
  }
  const on = (target, type, listener, capture = false) => target.addEventListener(type, listener, { signal, capture });
  on(window, 'pointerdown', event => { if (down && down.id !== event.pointerId) reset(); }, true);
  on(surface, 'pointerdown', event => {
    if (event.button !== 0 || !event.isPrimary || keyHeld) return;
    event.preventDefault();
    event.stopPropagation();
    if (controls.locked()) { wake(); return; }
    const box = surface.getBoundingClientRect();
    const x = event.clientX, y = event.clientY;
    if (event.pointerType !== 'mouse' && (x < 16 || x > innerWidth - 16 || y < 12 || y > innerHeight - 14)) return;
    down = { id: event.pointerId, x, y, box, position: video.currentTime, volume: video.muted ? 0 : video.volume, brightness };
    surface.setPointerCapture(event.pointerId);
    startHold();
  });
  on(surface, 'pointermove', event => {
    if (!down) { if (event.pointerType === 'mouse') wake(); return; }
    if (down.id !== event.pointerId) return;
    const { box, x, y } = down;
    const dx = event.clientX - x, dy = y - event.clientY;
    const distance = Math.hypot(dx, dy);
    if (distance > 8) { clearTimeout(hold); down.moved = true; }
    if (speed !== undefined || distance <= 12) return;
    if (!down.axis) {
      if (Math.abs(dx) > Math.abs(dy) * 1.5) down.axis = 'time';
      if (event.pointerType !== 'mouse' && Math.abs(dy) > Math.abs(dx) * 1.5)
        down.axis = x - box.left < box.width / 2 ? 'brightness' : 'volume';
    }
    if (!down.axis) return;
    cancelTap();
    wake();
    if (down.axis === 'time') {
      if (!controls.seekable()) return;
      const direction = getComputedStyle(surface).direction === 'rtl' ? -1 : 1;
      down.preview = clamp(down.position + swipeSeconds(direction * dx / box.width, video.duration, controls.fullPlayer()), video.duration);
      const change = Math.round(down.preview - down.position);
      hint((change < 0 ? '−' : '+') + clock(Math.abs(change)) + '  ·  ' + clock(down.preview) + ' / ' + clock(video.duration));
    } else if (down.axis === 'brightness') {
      brightness = clamp(down.brightness + dy * 2 / box.height);
      controls.dim(1 - brightness);
      controls.level('brightness', brightness);
    } else {
      const value = clamp(down.volume + dy * 2 / box.height);
      try {
        video.volume = value;
        if (Math.abs(video.volume - value) < 0.01) {
          video.muted = !value;
          controls.level('volume', value);
        } else hint(tr('Use device volume'));
      } catch { hint(tr('Use device volume')); }
    }
  });
  on(surface, 'pointerup', event => {
    if (down?.id !== event.pointerId) return;
    event.preventDefault();
    event.stopPropagation();
    const start = down;
    down = undefined;
    controls.level();
    const held = stopHold();
    if (held || start.moved) {
      cancelTap();
      if (start.preview !== undefined && controls.seekable()) seek(start.preview);
      hint('');
      wake();
      return;
    }
    tap(event, start.box);
  });
  for (const type of ['pointercancel', 'lostpointercapture']) on(surface, type, event => {
    if (down?.id === event.pointerId) reset();
  });
  for (const type of ['contextmenu', 'click', 'dblclick']) on(surface, type, event => {
    event.preventDefault(); event.stopPropagation();
  });
  function keyboard(event) {
    if (event.altKey || event.ctrlKey || event.metaKey || event.isComposing || event.defaultPrevented) return;
    const key = event.key.toLowerCase();
    const path = event.composedPath();
    if (key === 'escape') {
      if (!back()) return;
    } else {
      if (controls.locked() || controls.busy() ||
        path.some(node => node instanceof Element && (node.isContentEditable || node.matches('input,textarea,button,select,a[href],[role=slider]')))) return;
      if (key === ' ') {
        if (!event.repeat && !keyHeld && !down) {
          keyHeld = true; touched = false;
          startHold();
        }
      } else if (key === 'k' || key === 'mediaplaypause') { if (!event.repeat) toggle(); }
      else if (key === 'f') { if (!event.repeat) fullscreen(); }
      else if (key === 'm') video.muted = !video.muted;
      else if (['j', 'l', 'arrowleft', 'arrowright'].includes(key) && controls.seekable()) {
        const amount = key.length !== 1 && event.shiftKey ? 30 : skipSeconds;
        const direction = key === 'j' || key === 'arrowleft' ? -1 : 1;
        step(amount * direction * (key.length !== 1 && getComputedStyle(surface).direction === 'rtl' ? -1 : 1));
      } else return;
      wake();
    }
    event.preventDefault();
    event.stopImmediatePropagation();
  }
  on(window, 'keydown', keyboard, true);
  on(window, 'keyup', event => {
    if (event.key !== ' ' || !keyHeld) return;
    keyHeld = false;
    event.preventDefault();
    event.stopImmediatePropagation();
    if (!stopHold() && !touched && !controls.locked()) toggle();
  }, true);
  on(video, 'pause', () => { if (stopHold()) touched = true; });
  on(window, 'blur', reset);
  on(document, 'visibilitychange', reset);
  on(video, 'emptied', reset);
  signal.addEventListener('abort', reset, { once: true });
}
