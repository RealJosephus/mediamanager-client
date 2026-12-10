import assert from 'node:assert/strict';
import test from 'node:test';
import { commentWindow, laneCount, placeComments, windowSeconds } from '../../apps/tv/danmaku-timeline.ts';
import { readSettings } from '../../packages/app-state/src/danmaku.ts';
import { commentPort } from '../../apps/tv/danmaku-port.ts';

test('TV bursts reserve bounded lanes across fixed and scrolling comments and recover on reverse seeks', () => {
  const burst = Array.from({ length: 60_000 }, (_, i) => ({ timeSeconds: Math.floor(i / 1000), text: String(i),
    mode: (['bottom', 'top', 'scroll'] as const)[i % 3] }));
  const placed = placeComments(burst.reverse());
  const ends = new Array(laneCount).fill(0);
  for (const cue of placed) {
    assert.ok(cue.start >= ends[cue.lane]);
    ends[cue.lane] = cue.end;
  }
  for (const start of [45, 0, 51, 15, -3, 36]) {
    const window = commentWindow(placed, start);
    assert.deepEqual(window, placed.filter(cue => cue.end > start && cue.start < start + 2 * windowSeconds));
    assert.ok(window.length <= laneCount * 3);
  }
  const settings = { offset: -3.5, rules: [{ id: '0', kind: 'regex', pattern: 'spoiler', enabled: true }] };
  assert.deepEqual(readSettings(JSON.parse(JSON.stringify(settings))), settings);
  assert.throws(() => readSettings({ ...settings, rules: [{ ...settings.rules[0], pattern: '[' }] }));
});

test('teardown discards late services, rejects pending work and releases a TV VM only once', async () => {
  let releases = 0, exchanges = 0, disposals = 0;
  const slow = Promise.withResolvers<string>();
  const port = commentPort({ async exchange() { exchanges++; return '[{"service":"get","id":9,"args":["cache"]}]'; },
    release() { releases++; } }, () => slow.promise, () => { disposals++; });
  const result = port.call('load');
  await new Promise(resolve => setImmediate(resolve));
  port.close(); port.close(); slow.resolve('old title');
  await assert.rejects(result, /closed/);
  await assert.rejects(port.call('window'), /closed/);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual([exchanges, releases, disposals], [1, 1, 1]);
});
