import { holdDelay, maximumPlaybackRate, skipSeconds } from './controls.mjs';
import { pictureGestures } from './picture-gestures.mjs';

export function gestures(surface, video, controls, signal) {
  const { toggle, step, seek, wake, hide, hint, fullscreen, back, tr } = controls;
  let hold, keyHeld, release, touched = false, brightness = 100;
  const on = (target, type, listener, capture = false) => target.addEventListener(type, listener, { signal, capture });
  function boost() {
    if (video.paused || !controls.seekable() || controls.locked()) return;
    const before = video.playbackRate;
    try {
      const rate = Math.min(before * 2, maximumPlaybackRate);
      video.playbackRate = rate;
      if (video.playbackRate !== rate) return;
      hint('');
      controls.boost(true);
      return () => {
        try { video.playbackRate = before; } catch {}
        controls.boost(false);
      };
    } catch {}
  }
  function stopHold() {
    clearTimeout(hold);
    if (!release) return false;
    release();
    release = undefined;
    return true;
  }
  function reset() { keyHeld = false; stopHold(); picture.cancel(); }
  const picture = pictureGestures(surface, {
    isolated: true,
    accepts: event => event.composedPath().includes(surface),
    blocked: () => keyHeld || controls.locked() || controls.busy(),
    visible: controls.visible, wake, hide, toggle, fullscreen, seek, step, hint,
    clearStep: controls.clearStep, hold: boost, swipe: controls.swipe,
    position: () => video.currentTime, duration: () => controls.seekable() ? video.duration : 0,
    immersive: controls.fullPlayer,
    readLevel: kind => kind === 'brightness' ? brightness : video.muted ? 0 : video.volume * 100,
    level(kind, percent) {
      const value = percent / 100;
      if (kind === 'brightness') {
        brightness = percent;
        controls.dim(1 - value);
        controls.level(kind, value);
        return;
      }
      try {
        video.volume = value;
        if (Math.abs(video.volume - value) < .01) {
          video.muted = !value;
          controls.level(kind, value);
          return;
        }
      } catch {}
      hint(tr('systemVolume'));
    },
    endLevel: () => controls.level(),
  }, signal);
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
        if (!event.repeat && !keyHeld && !picture.active()) {
          keyHeld = true; touched = false;
          hold = setTimeout(() => { release = boost(); }, holdDelay);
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
  on(video, 'pause', () => { if (stopHold()) touched = true; if (picture.active()) picture.cancel(); });
  on(window, 'blur', reset);
  on(document, 'visibilitychange', reset);
  on(video, 'emptied', reset);
  signal.addEventListener('abort', reset, { once: true });
}
