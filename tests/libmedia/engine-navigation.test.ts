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
