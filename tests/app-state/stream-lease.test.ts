import assert from 'node:assert/strict';
import test from 'node:test';
import type { LibraryStream } from '../../packages/app-state/src/library.ts';
import { watchStreamLease } from '../../packages/app-state/src/stream-lease.ts';

const first: LibraryStream = { id: 'one', slotId: 'slot', selectedQualityId: 'auto',
  url: 'https://media.example/one', audioIndices: [], subtitleIndices: [], hasAudio: false, audioTracks: [],
  externalSubtitles: [], isHls: false, playMethod: 'DirectPlay', qualities: [], expiresAtMs: 18000, renewable: true };
const second = { ...first, url: 'https://media.example/two', expiresAtMs: 26000 };

test('revocation stops fixed and renewable decoders once, even during a late renewal', async t => {
  let now = 10000;
  t.mock.method(Date, 'now', () => now);
  const owner = new AbortController();
  const accessSignal = owner.signal;
  const events: string[] = [];
  const pending = Promise.withResolvers<LibraryStream>();
  const watch = (name: string, fixed = true) => watchStreamLease({
    ...first, expiresAtMs: fixed ? undefined : first.expiresAtMs, accessSignal,
  }, async () => { events.push('refresh'); return pending.promise; },
  () => events.push('replace'), () => events.push(name));
  const fixed = watch('fixed');
  watch('detached').close();
  const live = watch('live', false);
  t.after(live.close);
  now = 16000;
  live.check();
  assert.deepEqual([...events], ['refresh']);
  owner.abort();
  pending.resolve({ ...second, accessSignal });
  await pending.promise;
  await Promise.resolve();
  now = 30000;
  live.check();
  fixed.check();
  watch('late');
  assert.deepEqual(events, ['refresh', 'fixed', 'live', 'late']);
});

test('native clock samples can renew and expire a suspended panel without running its timers', async t => {
  let now = 10000;
  t.mock.method(Date, 'now', () => now);
  const accept = Promise.withResolvers<boolean>();
  const events: string[] = [];
  const lease = watchStreamLease(first, async (_id, until) => {
    events.push('refresh/' + until);
    if (events.length === 1) throw Error('offline');
    return second;
  }, () => events.push('reopen'), () => events.push('expired'), () => accept.promise);
  t.after(lease.close);
  now = 15999;
  lease.check();
  assert.deepEqual([...events], []);
  now = 16000;
  lease.check();
  lease.check();
  await Promise.resolve();
  now += 499;
  lease.check();
  assert.deepEqual([...events], ['refresh/18000']);
  now++;
  lease.check();
  await Promise.resolve();
  lease.check();
  accept.resolve(true);
  await Promise.resolve();
  now = 18001;
  lease.check();
  assert.deepEqual([...events], ['refresh/18000', 'refresh/18000']);
  now = 26000;
  lease.check();
  lease.check();
  assert.deepEqual(events, ['refresh/18000', 'refresh/18000', 'expired']);
});

test('a late native wake cannot rescue an expired or cancelled stream', async t => {
  let now = 10000;
  t.mock.method(Date, 'now', () => now);
  const events: string[] = [];
  const leases = ['fixed', 'stalled', 'cancelled'].map(id => watchStreamLease({ ...first, id, renewable: id !== 'fixed' },
    async () => { events.push('refresh'); return second; }, () => events.push('reopen'), () => events.push(id)));
  leases[2]!.close();
  now = 19000;
  for (const lease of leases) lease.check();
  assert.deepEqual(events, ['fixed', 'stalled']);
});

test('retry a transient renewal failure without resetting the hard expiry', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 10000 });
  const events: string[] = [];
  watchStreamLease(first, async (id, deadline) => {
    events.push(id + '/' + deadline);
    if (events.length === 1) throw Error('offline');
    return second;
  }, stream => events.push(stream.url), () => events.push('expired'));
  t.mock.timers.tick(5999);
  assert.deepEqual([...events], []);
  t.mock.timers.tick(1);
  await Promise.resolve();
  t.mock.timers.tick(500);
  await Promise.resolve();
  t.mock.timers.tick(5000);
  assert.deepEqual(events, ['one/18000', 'one/18000', second.url]);
});

test('cut off hung and non-renewable streams and ignore late completions after disposal', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 10000 });
  const refresh = Promise.withResolvers<LibraryStream>();
  const events: string[] = [];
  for (const name of ['hung', 'closed', 'fixed']) {
    const { close: cancel } = watchStreamLease({ ...first, renewable: name !== 'fixed' },
      () => { events.push('refresh/' + name); return refresh.promise; },
      () => events.push('reopened'), () => events.push('expired/' + name));
    if (name === 'closed') setTimeout(cancel, 6500);
  }
  t.mock.timers.tick(6000);
  t.mock.timers.tick(500);
  t.mock.timers.tick(1500);
  refresh.resolve(second);
  await Promise.resolve();
  assert.deepEqual(events, ['refresh/hung', 'refresh/closed', 'expired/hung', 'expired/fixed']);
});

test('a retained decoder must acknowledge each replacement before the previous deadline', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 10000 });
  const events: string[] = [];
  const third = { ...second, url: 'https://media.example/three', expiresAtMs: 36000 };
  watchStreamLease(first, async (_id, deadline) => deadline === 18000 ? second : third,
    stream => events.push('replace/' + stream.url), () => events.push('expired'), async (stream, previous) => {
      events.push('renew/' + previous);
      return stream === second;
    });
  t.mock.timers.tick(6000);
  await Promise.resolve();
  await Promise.resolve();
  t.mock.timers.tick(7499);
  assert.deepEqual([...events], ['renew/18000']);
  t.mock.timers.tick(1);
  await Promise.resolve();
  await Promise.resolve();
  t.mock.timers.tick(12000);
  assert.deepEqual(events, ['renew/18000', 'renew/26000', 'replace/' + third.url]);
});

test('a stalled decoder cannot extend a grant or reopen it after cancellation', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 10000 });
  const pending = Promise.withResolvers<boolean>();
  const events: string[] = [];
  for (const name of ['hung', 'closed']) {
    const { close: cancel } = watchStreamLease(first, async () => second,
      () => events.push('reopen/' + name), () => events.push('expired/' + name),
      () => { events.push('accept/' + name); return pending.promise; });
    if (name === 'closed') setTimeout(cancel, 6500);
  }
  t.mock.timers.tick(6000);
  await Promise.resolve();
  t.mock.timers.tick(2000);
  pending.resolve(true);
  await Promise.resolve();
  t.mock.timers.tick(20000);
  assert.deepEqual(events, ['accept/hung', 'accept/closed', 'expired/hung']);
});
