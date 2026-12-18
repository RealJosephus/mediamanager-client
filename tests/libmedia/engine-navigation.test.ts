import assert from 'node:assert/strict';
import test from 'node:test';
import { engineNavigation } from '../../apps/web/src/engine-navigation.ts';

test('seeks coalesce without crossing a pending manifest change', async () => {
  const calls: (bigint | string)[] = [];
  const gate = Promise.withResolvers<void>();
  const navigation = engineNavigation(new AbortController().signal, async timestamp => {
    calls.push(timestamp);
    await gate.promise;
  });
  const first = navigation.seek(12);
  await Promise.resolve();
  const seeks = [navigation.seek(8), navigation.seek(6)];
  const switchQuality = navigation.change(async () => { calls.push('switch'); });
  const last = navigation.seekMilliseconds(5300n);
  assert.deepEqual(calls, [12000n]);
  gate.resolve();
  await Promise.all([first, ...seeks, switchQuality, last]);
  assert.deepEqual(calls, [12000n, 6000n, 'switch', 5300n]);
});

test('failed switches do not block navigation and destroyed sessions cannot seek', async () => {
  const lifetime = new AbortController();
  const calls: bigint[] = [];
  const navigation = engineNavigation(lifetime.signal, async time => { calls.push(time); });
  const change = navigation.change(async () => { throw Error('switch failed'); });
  const seek = navigation.seek(1.002);
  await assert.rejects(change, /switch failed/);
  await seek;
  const pending = navigation.seek(4);
  lifetime.abort();
  await assert.rejects(pending, { name: 'AbortError' });
  assert.deepEqual(calls, [1002n]);
});

test('a buffered MSE seek stuck after switching audio gets one decoder refill at the same time', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const calls: (bigint | string)[] = [];
  const lifetime = new AbortController();
  const navigation = engineNavigation(lifetime.signal, async time => { calls.push(time); });
  const video = { currentTime: .384, readyState: 1, seeking: true, ended: false, error: null,
    buffered: { length: 1, start: () => 0, end: () => 10 } };
  navigation.watchMediaSource(video);
  await navigation.change(async () => { calls.push('French'); });
  t.mock.timers.tick(500);
  assert.deepEqual(calls, ['French']);
  t.mock.timers.tick(500);
  await Promise.resolve();
  assert.deepEqual(calls, ['French', 384n]);
  await new Promise(resolve => setImmediate(resolve));
  t.mock.timers.tick(5000);
  await Promise.resolve();
  assert.deepEqual(calls, ['French', 384n]);
});

test('normal or superseded MSE seeks never reset the user’s position', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const calls: bigint[] = [];
  const lifetime = new AbortController();
  const navigation = engineNavigation(lifetime.signal, async time => { calls.push(time); });
  const video = { currentTime: .4, readyState: 1, seeking: true, ended: false, error: null,
    buffered: { length: 1, start: () => 0, end: () => 10 } };
  navigation.watchMediaSource(video);
  const change = () => navigation.change(async () => {});
  const check = async () => {
    t.mock.timers.tick(1000);
    await Promise.resolve();
    assert.deepEqual(calls, []);
  };
  await change();
  video.seeking = false;
  await check();
  video.seeking = true;
  await change();
  video.currentTime = 2;
  await check();
  await change();
  video.buffered.length = 0;
  await check();
  video.buffered.length = 1;
  await change();
  const gate = Promise.withResolvers<void>();
  const newer = navigation.change(() => gate.promise);
  await check();
  gate.resolve();
  await newer;
  lifetime.abort();
  await check();
});
