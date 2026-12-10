import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate as flush } from 'node:timers/promises';
import { GroupPlayback, SyncPlayRoom, type SyncApi } from '../../packages/app-state/src/sync-play.ts';
import type { SourceSyncGroup, SyncAction, SyncEvent } from '../../packages/plugin-sdk/src/index.ts';

const group: SourceSyncGroup = { groupId: 'film-night', name: 'Film night', state: 'idle', participants: ['Alice'] };
const entry = { queueId: 'occurrence-1', itemId: 'movie' };
const queue: SyncEvent = { type: 'queue', groupId: group.groupId, entries: [entry, { ...entry, queueId: 'occurrence-2' }],
  currentId: entry.queueId, position: 9, prepare: true, repeat: 'none', shuffled: false };

function fixture(override: Partial<SyncApi> = {}) {
  const requests: (SyncAction['type'] | 'leave' | 'join')[] = [];
  let owned = false;
  const api: SyncApi = {
    async listSyncGroups() { return { groups: [group], canCreate: true }; }, async getSyncGroup() { return group; },
    async createSyncGroup() { return group; }, async joinSyncGroup() { requests.push('join'); }, async leaveSyncGroup() { requests.push('leave'); },
    async syncClock() { return { receivedMs: Date.now(), sentMs: Date.now() }; },
    decodeSyncEvent: (_slot, value) => value as SyncEvent, async sendSyncAction(_slot, action) { requests.push(action.type); }, ...override,
  };
  const room = new SyncPlayRoom('my-account', api, async () => {
    assert.ok(!owned); owned = true; return () => { owned = false; };
  });
  room.notice({ type: 'connected', slotId: room.slotId });
  async function frame(message: SyncEvent, slotId = room.slotId) { room.notice({ type: 'group-frame', slotId, message }); await flush(); }
  return { room, requests, frame, owned: () => owned };
}

test('only the joining account consumes frames and HTTP 204 alone does not grant membership', async t => {
  const { room, frame, requests, owned } = fixture();
  t.after(() => room.close());
  await frame({ type: 'joined', group });
  assert.equal(room.snapshot().group, undefined);
  await room.join(group.groupId);
  assert.ok(owned() && room.snapshot().pending);
  await frame({ type: 'joined', group }, 'another-account');
  await frame({ type: 'joined', group: { ...group, groupId: 'another-group' } });
  await room.request({ type: 'play' });
  assert.deepEqual(requests, ['join']);
  await frame({ type: 'joined', group });
  await frame(queue);
  const first = room.snapshot().playback!;
  await frame({ ...queue, groupId: 'another-group', currentId: 'occurrence-2' });
  assert.equal(room.snapshot().playback, first);
  await frame({ ...queue, prepare: false });
  assert.equal(room.snapshot().playback, first);
  await frame({ ...queue, currentId: 'occurrence-2' });
  assert.ok(!first.active);
  await first.request({ type: 'stop' });
  assert.equal(requests.includes('stop'), false);
  const second = room.snapshot().playback!;
  await frame({ type: 'command', groupId: group.groupId, queueId: entry.queueId, operation: 'stop', position: 0, atMs: 1, emittedAtMs: 1 });
  assert.equal(room.snapshot().playback, second);
  await room.disconnect();
  assert.equal(room.snapshot().rejoinId, group.groupId);
  assert.equal(owned(), false);
  room.notice({ type: 'connected', slotId: room.slotId });
  await frame({ type: 'joined', group });
  assert.equal(room.snapshot().group, undefined);
  assert.equal(requests.filter(type => type === 'join').length, 1);
  await room.join(group.groupId);
  await frame({ type: 'error', reason: 'missing' });
  assert.equal(room.snapshot().error, 'missing');
  assert.equal(room.snapshot().rejoinId, undefined);
  assert.equal(owned(), false);
});

test('late decoded commands and a closing join cannot outlive the owning connection', async () => {
  const response = Promise.withResolvers<void>(), decoding = Promise.withResolvers<SyncEvent>();
  const { room, frame, requests, owned } = fixture({
    joinSyncGroup: () => response.promise,
    decodeSyncEvent: (_slot, message) => message === 'slow' ? decoding.promise : message as SyncEvent,
  });
  const joining = room.join(group.groupId);
  await flush();
  await frame({ type: 'joined', group });
  room.notice({ type: 'group-frame', slotId: room.slotId, message: 'slow' });
  await flush();
  const closing = room.close();
  assert.equal(room.snapshot().group, undefined);
  assert.ok(owned(), 'hold exclusive membership until the pending request and leave have settled');
  decoding.resolve(queue); response.resolve();
  await Promise.all([closing, joining]);
  assert.deepEqual(requests, ['leave']);
  assert.equal(owned(), false);
  assert.equal(room.snapshot().playback, undefined);
});

test('decoder readiness, clock-corrected starts, stale seeks and teardown', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 10000 });
  const sent: SyncAction[] = [];
  const ticket = new GroupPlayback(entry, 9, 1, () => Date.now() + 2000, async a => { sent.push(a); },
    () => assert.fail('unexpected end'), () => assert.fail('player failed'));
  let paused = true, time = 0, buffering = true;
  const calls: string[] = [];
  ticket.attach({ state: () => ({ time, paused, ended: false, buffering }),
    async play() { calls.push('play'); paused = false; }, async pause() { calls.push('pause'); paused = true; },
    async seek(position) { calls.push('seek'); time = position; } });
  await flush();
  assert.deepEqual(sent, [{ type: 'buffering', queueId: entry.queueId, position: 9, playing: false, serverTimeMs: 12000 }]);
  buffering = false; ticket.observe(); ticket.observe();
  assert.deepEqual(sent[1], { type: 'ready', queueId: entry.queueId, position: 9, playing: false, serverTimeMs: 12000 });
  const command = { type: 'command', groupId: group.groupId, queueId: entry.queueId, position: 9, emittedAtMs: 12001, atMs: 12500 } as const;
  ticket.command({ ...command, operation: 'play' });
  t.mock.timers.tick(499); await flush(); assert.ok(paused);
  t.mock.timers.tick(1); await flush(); assert.ok(!paused);
  assert.deepEqual(calls, ['seek', 'play']);
  ticket.command({ ...command, operation: 'seek', position: 1, emittedAtMs: 11999 });
  await flush(); assert.equal(time, 9);
  ticket.command({ ...command, operation: 'seek', position: 20, emittedAtMs: 12500 });
  await flush();
  assert.equal(time, 20); assert.ok(paused);
  assert.deepEqual(sent.at(-1), { type: 'ready', queueId: entry.queueId, position: 20, playing: false, serverTimeMs: 12500 });
  ticket.command({ ...command, operation: 'play', position: 20, atMs: 11000, emittedAtMs: 12510 });
  await flush(); assert.equal(time, 21.5); assert.ok(!paused);
  ticket.command({ ...command, operation: 'play', atMs: 14000, emittedAtMs: 12511 });
  ticket.close(); t.mock.timers.tick(3000); await flush();
  assert.ok(paused);
});
