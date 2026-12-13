import assert from 'node:assert/strict';
import test from 'node:test';
import { createPlaybackPresentation } from '../../packages/libmedia-custom/src/playback-presentation.ts';

function harness() {
  const handlers = new Map<string, MediaSessionActionHandler | null>();
  const style = new Map<string, string>([['position', 'relative']]);
  const requests: ((lock: WakeLockSentinel) => void)[] = [];
  const navigator = {
    audioSession: { type: 'ambient' },
    mediaSession: { metadata: null, playbackState: 'none', setActionHandler(action: string, handler: MediaSessionActionHandler | null) {
      if (action === 'seekbackward') throw new DOMException('Unavailable', 'NotSupportedError');
      handlers.set(action, handler);
    } },
    wakeLock: { request: () => new Promise<WakeLockSentinel>(resolve => requests.push(resolve)) },
  };
  const document = Object.assign(new EventTarget(), { defaultView: { navigator }, visibilityState: 'visible' });
  const container = Object.assign(new EventTarget(), { ownerDocument: document, style: {
    getPropertyValue: (key: string) => style.get(key) ?? '', getPropertyPriority: () => '',
    setProperty(key: string, value: string) { if (value) style.set(key, value); else style.delete(key); },
  } });
  const actions: (string | number)[] = [];
  const clock = { time: 12, duration: 20, rate: 1 };
  const create = () => createPlaybackPresentation(container as unknown as HTMLElement, {
    play() { actions.push('play'); }, pause() { actions.push('pause'); },
    seek(time) { actions.push(time); }, position: () => clock.time, duration: () => clock.duration, playbackRate: () => clock.rate,
  });
  const dispatch = (details: MediaSessionActionDetails) => handlers.get(details.action)?.(details);
  return { create, handlers, dispatch, navigator, requests, document, actions, style, clock };
}
const settle = () => new Promise(resolve => setImmediate(resolve));

test('only the active player publishes a finite system timeline and clears it on release', () => {
  const h = harness(), first = h.create(), second = h.create();
  const positions: (MediaPositionState | undefined)[] = [];
  Object.assign(h.navigator.mediaSession, { setPositionState(state?: MediaPositionState) { positions.push(state); } });
  first.updatePosition();
  assert.deepEqual(positions, []);
  first.activate();
  assert.deepEqual(positions.at(-1), { position: 12, duration: 20, playbackRate: 1 });
  h.clock.time = 35; h.clock.rate = 1.5;
  first.setPlaying(false);
  assert.deepEqual(positions.at(-1), { position: 20, duration: 20, playbackRate: 1.5 });
  h.clock.time = -1;
  first.updatePosition();
  assert.deepEqual(positions.at(-1), { position: 0, duration: 20, playbackRate: 1.5 });
  h.clock.duration = Infinity;
  first.updatePosition(); first.updatePosition();
  assert.equal(positions.length, 4);
  assert.equal(positions.at(-1), undefined);
  Object.assign(h.clock, { duration: 60, time: 8, rate: 1 });
  first.updatePosition();
  second.activate();
  assert.deepEqual(positions.slice(-2), [undefined, { position: 8, duration: 60, playbackRate: 1 }]);
  const published = positions.length;
  first.destroy(); first.updatePosition();
  assert.equal(positions.length, published);
  second.destroy(); second.destroy();
  assert.deepEqual(positions.slice(published), [undefined]);
});

test('the last player owns system controls and restores audio, media, and viewport state on disposal', async () => {
  const h = harness();
  const old = h.create(), current = h.create();
  old.activate(); old.setPlaying(true); old.setImmersive(true);
  assert.equal(h.navigator.audioSession.type, 'playback');
  assert.equal(h.navigator.mediaSession.playbackState, 'playing');
  assert.equal(h.style.get('width'), '100dvw');
  assert.equal(h.style.get('height'), '100dvh');
  const stale = h.handlers.get('pause')!;
  current.activate(); current.setPlaying(true);
  assert.equal(h.style.get('position'), 'relative');
  old.destroy(); stale({ action: 'pause' });
  h.dispatch({ action: 'play' }); h.dispatch({ action: 'pause' });
  h.dispatch({ action: 'seekto', seekTime: -1 }); h.dispatch({ action: 'seekforward', seekOffset: 30 });
  await settle();
  assert.deepEqual(h.actions, ['play', 'pause', 0, 20]);
  current.setPlaying(false);
  assert.equal(h.navigator.mediaSession.playbackState, 'paused');
  current.destroy(); current.destroy();
  assert.equal(h.navigator.mediaSession.playbackState, 'none');
  assert.equal(h.navigator.audioSession.type, 'ambient');
  assert.deepEqual([...h.handlers.values()], [null, null, null, null]);
});

test('releases pending screen locks on hide, reacquires on return and handles late grants after disposal', async () => {
  const h = harness(), session = h.create();
  let releases = 0;
  const lock = () => Object.assign(new EventTarget(), { release: async () => { releases++; } }) as WakeLockSentinel;
  session.activate(); session.setImmersive(true);
  assert.equal(h.requests.length, 0);
  session.setPlaying(true); session.setPlaying(true);
  assert.equal(h.requests.length, 1);
  h.document.visibilityState = 'hidden'; h.document.dispatchEvent(new Event('visibilitychange'));
  h.requests.shift()!(lock()); await settle();
  assert.equal(releases, 1);
  h.document.visibilityState = 'visible'; h.document.dispatchEvent(new Event('visibilitychange'));
  h.requests.shift()!(lock()); await settle();
  session.setPlaying(false);
  assert.equal(releases, 2);
  session.setPlaying(true);
  session.destroy();
  h.requests.shift()!(lock()); await settle();
  assert.equal(releases, 3);
  assert.deepEqual([...h.style], [['position', 'relative']]);
});
test('Escape dismisses a child dialog before the immersive presentation', () => {
  const h = harness(), session = h.create();
  let childOpen = true;
  Object.assign(h.document, { querySelectorAll: () => [{ contains: () => true }, ...(childOpen ? [{ contains: () => false }] : [])] });
  session.activate(); session.setImmersive(true);
  function escape(handled = false) {
    const event = Object.assign(new Event('keydown', { cancelable: true }), { key: 'Escape' });
    if (handled) event.preventDefault();
    h.document.dispatchEvent(event);
  }
  escape();
  assert.equal(h.style.get('position'), 'fixed');
  childOpen = false;
  escape(true);
  assert.equal(h.style.get('position'), 'fixed');
  escape();
  assert.equal(h.style.get('position'), 'relative');
  session.destroy();
});
