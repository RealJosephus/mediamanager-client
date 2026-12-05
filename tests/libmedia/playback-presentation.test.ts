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
  const create = () => createPlaybackPresentation(container as unknown as HTMLElement, {
    play() { actions.push('play'); }, pause() { actions.push('pause'); },
    seek(time) { actions.push(time); }, position: () => 12, duration: () => 20,
  });
  const dispatch = (details: MediaSessionActionDetails) => handlers.get(details.action)?.(details);
  return { create, handlers, dispatch, navigator, requests, document, actions, style };
}
const settle = () => new Promise(resolve => setImmediate(resolve));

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
