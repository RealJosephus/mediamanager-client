export const skipSeconds = 5;
export const holdDelay = 400;
export const maximumPlaybackRate = 4;

/** @param {number} maximum */
export function rateSteps(maximum) {
  return Array.from({ length: Math.floor(Math.min(maximum, maximumPlaybackRate) * 2) }, (_, i) => (i + 1) / 2);
}

/** @returns {'wide' | 'medium' | 'phone'} */
export function playerLayout(width) {
  return width >= 640 ? 'wide' : width >= 452 ? 'medium' : 'phone';
}

export function panelAtBottom(layout, group) {
  return group === 'queue' || group === 'quality' || layout !== 'phone' && group === 'episodes' ||
    layout === 'wide' && (group === 'tracks' || group === 'settings');
}

export function sizePlayer(stage, header) {
  header.toggleAttribute('data-compact', header.clientWidth < 540);
  header.toggleAttribute('data-tight', header.clientWidth < 294);
  const height = stage.getBoundingClientRect().height;
  stage.toggleAttribute('data-short-picture', height < 270);
  stage.toggleAttribute('data-low-picture', height < 206);
  stage.toggleAttribute('data-minimal-picture', height < 166);
}

// A decoder can still report the old position when the next tap arrives.
// Accumulate from the pending target and report only the distance actually travelled.
export function skipTarget(previous, time, duration, seconds, now) {
  const pending = previous && now < previous.expires &&
    (Math.abs(time - previous.at) < 1 || Math.abs(time - previous.target) < .1) ? previous : undefined;
  const base = pending?.target ?? time;
  const target = Math.min(duration, Math.max(0, base + seconds));
  const total = (pending && Math.sign(pending.total) === Math.sign(seconds) ? pending.total : 0) + target - base;
  return { at: time, base, target, total, expires: now + 1000 };
}

/** @param {number} seconds */
export function formatPlaybackTime(seconds) {
  if (!Number.isFinite(seconds)) return '–:––';
  const value = Math.max(0, Math.floor(seconds)), hours = Math.floor(value / 3600);
  return (hours ? hours + ':' : '') + String(Math.floor(value / 60) % 60).padStart(hours ? 2 : 1, '0') + ':' + String(value % 60).padStart(2, '0');
}

export function skipFeedback(total) {
  return (total < 0 ? '−' : '+') + formatPlaybackTime(Math.round(Math.abs(total)));
}

/**
 * @param {'hover' | 'pinned' | undefined} state
 * @param {'enter' | 'leave' | 'toggle'} action
 * @returns {'hover' | 'pinned' | undefined}
 */
export function durationDisplay(state, action) {
  if (action === 'toggle') return state === 'pinned' ? undefined : 'pinned';
  if (action === 'enter') return state ?? 'hover';
  return state === 'hover' ? undefined : state;
}

// Keep short drags linear. Allow 8% at each edge for the bezel and OS navigation.
export function swipeSeconds(fraction, duration, fullscreen) {
  if (!fullscreen) return fraction * Math.min(120, duration / 5);
  const distance = Math.abs(fraction);
  const fullSweep = 0.84;
  if (distance >= fullSweep) return Math.sign(fraction) * 90;
  const extra = Math.max(0, distance - 0.5) / (fullSweep - 0.5);
  return Math.sign(fraction) * 90 * (distance + (1 - fullSweep) * extra ** 2);
}

export function boostCycle(rate) {
  return 2000 / rate + 'ms';
}

// Shared by the client and the isolated site players. Cut-outs use even-odd fill.
export const osdPaths = {
  sun: 'M17.5 12a5.5 5.5 0 1 1-11 0 5.5 5.5 0 1 1 11 0ZM11 1h2v3h-2ZM11 20h2v3h-2ZM1 11h3v2H1ZM20 11h3v2h-3ZM3.5 5 5 3.5l2 2L5.5 7ZM17 18.5l1.5-1.5 2 2-1.5 1.5ZM3.5 19l2-2L7 18.5l-2 2ZM17 5.5l2-2L20.5 5l-2 2Z',
  play: 'M6 4.5a1.4 1.4 0 0 1 2.1-1.2l12.2 7.5a1.4 1.4 0 0 1 0 2.4L8.1 20.7A1.4 1.4 0 0 1 6 19.5Z',
  pause: 'M5 5a1 1 0 0 1 1-1h2.5a1 1 0 0 1 1 1v14a1 1 0 0 1-1 1H6a1 1 0 0 1-1-1ZM14.5 5a1 1 0 0 1 1-1H18a1 1 0 0 1 1 1v14a1 1 0 0 1-1 1h-2.5a1 1 0 0 1-1-1Z',
  volume: 'M2 9a1 1 0 0 1 1-1h4l4.4-4a.7.7 0 0 1 1.2.5v15a.7.7 0 0 1-1.2.5L7 16H3a1 1 0 0 1-1-1ZM15 7.5a5 5 0 0 1 0 9v-9ZM16.3 2.9a9.7 9.7 0 0 1 0 18.2v-2.4a7.5 7.5 0 0 0 0-13.4Z',
  mute: 'M2 9a1 1 0 0 1 1-1h4l4.4-4a.7.7 0 0 1 1.2.5v15a.7.7 0 0 1-1.2.5L7 16H3a1 1 0 0 1-1-1ZM15 9l1.5-1.5L19 10l2.5-2.5L23 9l-2.5 2.5L23 14l-1.5 1.5L19 13l-2.5 2.5L15 14l2.5-2.5Z',
  subtitles: 'M4 4h16q2 0 2 2v12q0 2-2 2H4q-2 0-2-2V6q0-2 2-2ZM11.3 9.3A3.6 3.9 0 1 0 11.3 14.7l-1.4-1.3a1.7 2 0 1 1 0-2.8ZM19.4 9.3A3.6 3.9 0 1 0 19.4 14.7L18 13.4a1.7 2 0 1 1 0-2.8Z',
  settings: 'M19.71 8.8 20.14 10.12 22.47 10.34 22.47 13.66 20.14 13.88 19.71 15.2 19.08 16.42 20.58 18.23 18.23 20.58 16.42 19.08 15.2 19.71 13.88 20.14 13.66 22.47 10.34 22.47 10.12 20.14 8.8 19.71 7.58 19.08 5.77 20.58 3.42 18.23 4.92 16.42 4.29 15.2 3.86 13.88 1.53 13.66 1.53 10.34 3.86 10.12 4.29 8.8 4.92 7.58 3.42 5.77 5.77 3.42 7.58 4.92 8.8 4.29 10.12 3.86 10.34 1.53 13.66 1.53 13.88 3.86 15.2 4.29 16.42 4.92 18.23 3.42 20.58 5.77 19.08 7.58ZM16 12a4 4 0 1 0-8 0 4 4 0 1 0 8 0Z',
  pip: 'M3 4h18q1.5 0 1.5 1.5V18q0 2-1.5 2H3q-1.5 0-1.5-2V5.5Q1.5 4 3 4ZM4 6.5v11h16v-11ZM11 10h8v6.5h-8Z',
  tv: 'M4 3h16q2 0 2 2v12q0 2-2 2h-4v-2.5h3.5v-11h-15V8H2V5q0-2 2-2ZM2 10a12 12 0 0 1 12 12h-2.5A9.5 9.5 0 0 0 2 12.5ZM2 14a8 8 0 0 1 8 8H7.5A5.5 5.5 0 0 0 2 16.5ZM2 18a4 4 0 0 1 4 4H2Z',
  people: 'M13 8a4.2 4.2 0 1 1-8.4 0A4.2 4.2 0 1 1 13 8ZM1 20v-1c0-7 15.6-7 15.6 0v1q0 1-1 1H2q-1 0-1-1ZM14 4a4.2 4.2 0 1 1 0 8 6.4 6.4 0 0 0 0-8ZM16 14q7 0 7 5v1q0 1-1 1h-3.5q.7-5-2.5-7Z',
  'list-tree': 'M3 4h18v2.6H3ZM3 10.7h9v2.6H3ZM3 17.4h9V20H3ZM15 10l7 5-7 5Z',
  shader: 'M9 3q1.6 9 9 10-7.4 1-9 10Q7.4 14 0 13 7.4 12 9 3ZM18 0q1 5 6 6-5 1-6 6-1-5-6-6 5-1 6-6Z',
  folder: 'M2 6q0-2 2-2h6l2 2h8q2 0 2 2v10q0 2-2 2H4q-2 0-2-2Z',
  library: 'M2 3h4v18H2ZM8 3h4v18H8ZM13.5 4l4-1 5 17-4 1Z',
  lock: 'M6 10V7a6 6 0 1 1 12 0v3q2 0 2 2v8q0 2-2 2H6q-2 0-2-2v-8q0-2 2-2ZM8.5 10h7V7a3.5 3.5 0 0 0-7 0ZM11 15v3a1 1 0 0 0 2 0v-3a1 1 0 0 0-2 0Z',
  unlock: 'M6 10V7a6 6 0 0 1 12 0h-2.5a3.5 3.5 0 0 0-7 0v3H18q2 0 2 2v8q0 2-2 2H6q-2 0-2-2v-8q0-2 2-2ZM11 15v3a1 1 0 0 0 2 0v-3a1 1 0 0 0-2 0Z',
  expand: 'M3 3h7v3H6v4H3ZM14 3h7v7h-3V6h-4ZM3 14h3v4h4v3H3ZM18 14h3v7h-7v-3h4Z',
  shrink: 'M7 3h3v7H3V7h4ZM14 3h3v4h4v3h-7ZM3 14h7v7H7v-4H3ZM14 14h7v3h-4v4h-3Z',
  comments: 'M4 3h16q2 0 2 2v11q0 2-2 2H10l-5 4v-4H4q-2 0-2-2V5q0-2 2-2ZM6 7v2h7V7ZM15 7v2h3V7ZM6 12v2h3v-2ZM11 12v2h7v-2Z',
  back: 'M3 12 12 3l1.8 1.8-6 6H21v2.4H7.8l6 6L12 21Z',
  close: 'M5.5 3.5 12 10l6.5-6.5 2 2L14 12l6.5 6.5-2 2L12 14l-6.5 6.5-2-2L10 12 3.5 5.5Z',
  quality: 'M4 4h16q2 0 2 2v12q0 2-2 2H4q-2 0-2-2V6q0-2 2-2ZM5 8v8h2v-3h2v3h2V8H9v3H7V8ZM13 8v8h2.5a3.5 4 0 1 0 0-8ZM15 10h.5a1.6 2 0 1 1 0 4H15Z',
};

export function rateLabel(value) {
  return (Number.isInteger(value) ? value.toFixed(1) : String(value)) + 'x';
}

// The same transport tree is rendered by React in the app and by a small
// DOM factory in a page without React or access to the host. Slots are nodes,
// never HTML from a source. The decoder owns the current play and seek state.
export function skipButton(h, forward, label, skip) {
  return h('button', { type: 'button', className: 'transport-skip', 'data-direction': forward ? 'forward' : 'back',
    'aria-label': label, title: label, onClick: () => skip(forward ? skipSeconds : -skipSeconds) },
  h('svg', { viewBox: '0 0 32 32', width: 30, height: 30, fill: 'currentColor', 'aria-hidden': true },
    h('path', { d: 'M17 1 9.5 6 17 11V7.5a9.5 9.5 0 1 1-9.17 5.57l-2.45-1.13A12.2 12.2 0 1 0 17 4.8Z' }),
    h('text', { x: 16, y: 21.5, textAnchor: 'middle', fontSize: 12, fontWeight: 750 }, skipSeconds)));
}

export function transportView(h, slots) {
  const { playLabel, canSeek, skip } = slots;
  return h('div', { className: 'controls', ref: slots.ref },
    slots.title,
    h('div', { className: 'timeline-row' }, slots.time, slots.timeline),
    h('div', { className: 'transport-row' },
      canSeek && skipButton(h, false, slots.backLabel, skip),
      h('button', { type: 'button', className: 'transport-play', title: playLabel, 'aria-label': playLabel,
        'aria-keyshortcuts': 'Space K MediaPlayPause', onClick: slots.toggle }, slots.playIcon),
      canSeek && skipButton(h, true, slots.forwardLabel, skip),
      slots.next, slots.levels,
      h('span', { className: 'transport-spacer' }),
      slots.rate, h('span', { className: 'transport-menus' }), slots.lock, slots.pip, slots.theater, slots.fullscreen));
}
