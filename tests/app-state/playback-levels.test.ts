import assert from 'node:assert/strict';
import test from 'node:test';
import { applySoundCommand, playbackLevels, rateSteps } from '../../packages/app-state/src/playback-levels.ts';

test('remote sound uses the current player gain and reports rejected or unavailable decoder writes', async () => {
  const calls: [string, number][] = [];
  const control = playbackLevels({ volume: 97, muted: false }, 2, (key, value) => { calls.push([key, value]); });
  await applySoundCommand(control, { type: 'volume-up' });
  await applySoundCommand(control, { type: 'volume-down' });
  await applySoundCommand(control, { type: 'mute' });
  await applySoundCommand(control, { type: 'mute' });
  await applySoundCommand(control, { type: 'unmute' });
  await applySoundCommand(control, { type: 'volume', level: 0 });
  await applySoundCommand(control, { type: 'toggle-mute' });
  await assert.rejects(applySoundCommand(control, { type: 'volume', level: 101 }), /invalid-setting/);
  assert.deepEqual(calls, [['volume', 100], ['volume', 95], ['muted', 1], ['muted', 0], ['volume', 0], ['volume', 5]]);
  const rejected = playbackLevels({ muted: false }, 2, () => { throw Error('closed'); });
  await assert.rejects(applySoundCommand(rejected, { type: 'volume-up' }), /unavailable/);
  await assert.rejects(applySoundCommand(rejected, { type: 'mute' }), /unavailable/);
  assert.equal(rejected.read().muted, false);
});

test('volume drags, muting and a held speed restore through one asynchronous decoder', async () => {
  const calls: [string, number][] = [];
  let release!: () => void;
  const wait = new Promise<void>(resolve => { release = resolve; });
  const control = playbackLevels({ volume: 95, rate: 1.25, muted: true }, 2, (key, value) => {
    calls.push([key, value]);
    if (calls.length === 1) return wait;
  });
  const restore = control.hold()!;
  await Promise.resolve();
  assert.equal(control.read().rate, 2);
  assert.equal(control.saved().rate, 1.25);
  void control.volume(10);
  void control.volume(24.6);
  void control.stepRate(0.25);
  assert.equal(control.read().rate, 2);
  restore();
  restore();
  control.refresh({ rate: 2 });
  assert.deepEqual(control.saved(), { rate: 1.5, volume: 25, muted: false });
  release();
  await control.update({});
  assert.deepEqual(calls, [['rate', 2], ['volume', 25], ['muted', 0], ['rate', 1.5]]);
  await control.volume(-1);
  await control.toggleMute();
  assert.equal(control.read().volume, 5);
  await control.toggleMute();
  assert.equal(control.read().muted, true);
  await control.volume(110);
  assert.equal(control.read().volume, 100);
  assert.equal(control.read().muted, false);
});

test('unsupported channels stay absent and rejected levels roll back to acknowledged values', async () => {
  assert.deepEqual(rateSteps(2), [0.5, 1, 1.5, 2]);
  assert.deepEqual(rateSteps(5), [0.5, 1, 1.5, 2, 2.5, 3, 3.5, 4]);
  const control = playbackLevels({ muted: false, volume: NaN }, 2, () => { throw Error('replaced'); });
  assert.equal(control.hold(), undefined);
  await control.update({ rate: 2, volume: 30 });
  assert.deepEqual(control.read(), { muted: false, failed: undefined });
  await control.toggleMute();
  assert.equal(control.read().failed, 'muted');
  assert.equal(control.read().muted, false);
  control.refresh({ rate: 1, volume: 50, muted: false });
  await control.update({ rate: 3, volume: -1 });
  assert.deepEqual(control.saved(), { rate: 1, volume: 50, muted: false });
});

test('a speed hold follows the selected rate and restores the latest setting', async () => {
  const control = playbackLevels({ rate: 1.25 }, 4, () => {});
  const restore = control.hold()!;
  assert.equal(control.read().rate, 2.5);
  assert.ok(control.read().boosting);
  await control.stepRate(.25);
  assert.equal(control.read().rate, 3);
  await control.update({ rate: 2.25 });
  assert.equal(control.read().rate, 4);
  restore();
  assert.equal(control.read().rate, 2.25);
  assert.ok(!control.read().boosting);
});

test('four times is the speed limit and holding at high speed never slows playback', async () => {
  const writes: number[] = [];
  const control = playbackLevels({ rate: 3.75 }, 5, (_, value) => { writes.push(value); });
  await control.stepRate(.25);
  await control.stepRate(.25);
  const release = control.hold()!;
  assert.equal(control.read().rate, 4);
  release();
  await control.update({ rate: 4.25 });
  assert.deepEqual(writes, [4]);
});
