import assert from 'node:assert/strict';
import test from 'node:test';
import { panelSnapshot } from '../../apps/web/src/native-panel-status.ts';

test('a stable native clock reuses the panel without swallowing external changes', () => {
  const film = {
    title: 'Movie.mkv', trackRevision: 7, time: 4, paused: true, ended: false, duration: 123,
    levels: { muted: false, volume: 68 }, safeAreaPixels: { top: 10, bottom: 20 },
    playbackFilters: ['colour', 'audio'], savedLayout: { eyes: { swap: true } }, notice: null as string | null,
  };
  const polled = structuredClone(film);
  polled.levels = { volume: 68, muted: false };
  assert.equal(panelSnapshot(film, polled), film);
  for (const change of [
    { time: 5 }, { trackRevision: 8 }, { title: 'Another.mkv' }, { paused: false }, { ended: true },
    { levels: { volume: 72, muted: false } }, { safeAreaPixels: { top: 11, bottom: 20 } },
    { playbackFilters: ['audio', 'colour'] }, { savedLayout: { eyes: { swap: false } } },
    { notice: 'ended' }, { keepControlsVisible: true },
  ]) {
    const next = { ...polled, ...change };
    assert.equal(panelSnapshot(film, next), next);
    assert.equal(panelSnapshot(next, film), film);
  }
});
