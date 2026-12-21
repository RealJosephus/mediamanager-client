import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate as flush } from 'node:timers/promises';
import { nativePreviews } from '../../packages/app-state/src/native-previews.ts';

const image = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIW2P4z8DwHwAFAAH/VscvDQAAAABJRU5ErkJggg==';

test('native hovers check the demuxer first and reuse the polled command and its decoded frame', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 10000 });
  const calls: { id: number; seconds: number; action: string }[] = [], shown: string[] = [];
  const replies = ['pending', 'probe', 'pending', image];
  const previews = nativePreviews({ revision: 4, async read(revision, request) {
    assert.equal(revision, 4);
    calls.push(JSON.parse(request));
    return replies.shift()!;
  } });
  for (const seconds of [NaN, -1, 0, 3.75, 135.5]) previews.hover(seconds, value => shown.push(value));
  t.mock.timers.tick(16); await flush();
  t.mock.timers.tick(32); await flush();
  t.mock.timers.tick(171); await flush();
  assert.deepEqual(calls.map(c => c.action), ['cache', 'cache']);
  t.mock.timers.tick(1); await flush();
  t.mock.timers.tick(32); await flush();
  assert.deepEqual(calls.map(c => c.action), ['cache', 'cache', 'probe', 'probe']);
  assert.ok(calls.every(c => c.seconds === 135.5 && c.id === calls[0]!.id));
  assert.deepEqual(shown, [image]);
  previews.hover(135.5, value => shown.push(value));
  assert.deepEqual(shown, [image, image]);
  previews.cancel();
  t.mock.timers.tick(3000); await flush();
  assert.equal(calls.length, 4);
});

test('moving or leaving cancels native work, including a late bridge reply and a scheduled range', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 10000 });
  const calls: string[] = [], shown: string[] = [];
  let release!: (value: string) => void;
  const previews = nativePreviews({ revision: 8, async read(_, request) {
    const { seconds, action } = JSON.parse(request);
    calls.push(seconds + '/' + action);
    if (action === 'cancel') return 'empty';
    if (seconds === 4) return new Promise<string>(resolve => { release = resolve; });
    return seconds === 17 ? 'probe' : 'pending';
  } });
  const show = (value: string) => shown.push(value);
  previews.hover(4, show);
  t.mock.timers.tick(16); await flush();
  previews.hover(17, show);
  release(image);
  t.mock.timers.tick(16); await flush();
  previews.cancel();
  t.mock.timers.tick(250); await flush();
  previews.hover(20, show);
  t.mock.timers.tick(16); await flush();
  t.mock.timers.tick(2400); await flush();
  assert.deepEqual(calls, ['4/cache', '4/cancel', '17/cache', '17/cancel', '20/cache', '20/cache', '20/cancel']);
  assert.deepEqual(shown, []);
});

test('preview history is bounded per decoder revision and accepts only inline images from a live bridge', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const shown: string[] = [], reads: number[] = [];
  const source = { revision: 19, async read(_: number, request: string) {
    const { seconds } = JSON.parse(request);
    reads.push(seconds);
    if (seconds === 100) return 'https://example.test/preview.png';
    if (seconds === 101) return 'data:image/png;base64,' + 'A'.repeat(90_000);
    if (seconds === 102) throw new Error('Surface closed');
    return image;
  } };
  const previews = nativePreviews(source);
  const show = (value: string) => shown.push(value);
  for (let second = 0; second <= 64; second++) {
    previews.hover(second, show);
    t.mock.timers.tick(16); await flush();
  }
  for (const seconds of [1, 0, 100, 101, 102]) {
    previews.hover(seconds, show);
    t.mock.timers.tick(16); await flush();
  }
  nativePreviews({ ...source, revision: 20 }).hover(1, show);
  t.mock.timers.tick(16); await flush();
  assert.deepEqual(reads.slice(65), [0, 100, 101, 102, 102, 1]);
  assert.equal(shown.length, 68);
  assert.ok(shown.every(value => value === image));
});
