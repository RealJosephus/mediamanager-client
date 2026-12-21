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

test('a directory refresh cannot confirm a group write or hide a creation denial', async t => {
  let offline = true;
  const { room, frame, requests, owned } = fixture({
    async listSyncGroups() {
      if (offline) throw new Error('request');
      return { groups: [group], canCreate: true };
    },
    async createSyncGroup(_, name) {
      if (name === 'offline') throw new Error('request');
      if (name === 'restricted') throw new Error('forbidden');
      return group;
    },
    async joinSyncGroup() { throw new Error('request'); },
  });
  t.after(() => room.close());
  await room.create('offline');
  await assert.rejects(room.list(), /request/);
  assert.equal(room.snapshot().listFailed, true);
  assert.equal(room.snapshot().error, 'create-unconfirmed');
  offline = false;
  await room.list();
  assert.equal(room.snapshot().listFailed, false);
  assert.equal(room.snapshot().error, 'create-unconfirmed');
  assert.deepEqual(requests, ['leave']);
  assert.equal(owned(), false);
  room.dismissLobbyError();
  assert.equal(room.snapshot().error, undefined);
  await room.create('restricted');
  await room.list();
  assert.equal(room.snapshot().error, 'create-denied');
  await room.create('awaiting approval');
  await frame({ type: 'error', reason: 'denied', groupId: group.groupId });
  assert.equal(room.snapshot().error, 'create-denied');
  await room.join(group.groupId);
  await room.list();
  assert.equal(room.snapshot().error, 'join-unconfirmed');
  assert.equal(owned(), false);
  await room.join('removed');
  await room.list();
  assert.equal(room.snapshot().error, 'missing');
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

test('create confirms the server-assigned group when socket frames precede the HTTP result', async t => {
  const response = Promise.withResolvers<SourceSyncGroup>();
  const { room, frame } = fixture({ createSyncGroup: () => response.promise });
  t.after(() => room.close());
  const creating = room.create('Film night');
  await flush();
  await frame({ type: 'joined', group: { ...group, groupId: 'old-room' } });
  await frame({ type: 'joined', group });
  await frame(queue);
  assert.equal(room.snapshot().group, undefined);
  response.resolve(group);
  await creating; await flush();
  assert.equal(room.snapshot().group?.groupId, group.groupId);
  assert.equal(room.snapshot().playback?.entry.queueId, entry.queueId);
});

test('a failed leave retains ownership and closing during the retry sends only one more leave', async () => {
  const outgoing = Promise.withResolvers<void>();
  let leaves = 0;
  const { room, frame, owned } = fixture({ async leaveSyncGroup() {
    if (++leaves === 1) throw new Error('request');
    await outgoing.promise;
  } });
  await room.join(group.groupId);
  await frame({ type: 'joined', group });
  await room.leave();
  assert.ok(owned() && !room.snapshot().pending);
  assert.equal(room.snapshot().group?.groupId, group.groupId);
  const retry = room.leave();
  await flush();
  const closing = room.close();
  assert.ok(owned());
  outgoing.resolve();
  await Promise.all([closing, retry]);
  assert.equal(leaves, 2);
  assert.equal(owned(), false);
});

test('revoked permission tears down the decoder and releases the account claim', async () => {
  const { room, frame, requests, owned } = fixture({ async sendSyncAction(_slot, action) {
    if (action.type === 'play') throw new Error('forbidden');
  } });
  await room.join(group.groupId);
  await frame({ type: 'joined', group });
  await frame(queue);
  const binding = room.snapshot().playback!;
  await assert.rejects(binding.request({ type: 'play' }), /forbidden/);
  await flush();
  assert.ok(!owned() && !binding.active);
  assert.equal(room.snapshot().error, 'denied');
  assert.deepEqual(requests, ['join', 'leave']);
  await room.close();
});

test('a confirmed departure survives a lost HTTP response', async () => {
  const response = Promise.withResolvers<void>();
  const { room, frame, owned } = fixture({ leaveSyncGroup: () => response.promise });
  await room.join(group.groupId);
  await frame({ type: 'joined', group });
  const leaving = room.leave();
  await flush();
  await frame({ type: 'left', groupId: group.groupId });
  assert.equal(room.snapshot().group, undefined);
  response.reject(new Error('request'));
  await leaving;
  assert.equal(owned(), false);
  await room.close();
});

test('a confirmed join survives a dropped response, but a permission denial closes the group', async t => {
  const joins = [Promise.withResolvers<void>(), Promise.withResolvers<void>()] as const;
  let index = 0;
  const { room, frame, requests, owned } = fixture({ joinSyncGroup() { return joins[index++]!.promise; } });
  t.after(() => room.close());
  const joining = room.join(group.groupId);
  await flush();
  await frame({ type: 'joined', group });
  await frame(queue);
  joins[0].reject(new Error('request'));
  await joining;
  const playback = room.snapshot().playback;
  assert.ok(playback?.active && owned());
  assert.equal(room.snapshot().error, undefined);
  assert.ok(!requests.includes('leave'));
  const refreshing = room.refresh();
  await flush();
  await frame({ type: 'joined', group });
  joins[1].reject(new Error('forbidden'));
  await refreshing;
  assert.equal(room.snapshot().error, 'denied');
  assert.ok(!playback.active && !owned());
  assert.equal(requests.filter(type => type === 'leave').length, 1);
});

test('socket confirmation is specific to the requested queue even for duplicate and shuffled items', async t => {
  const sends = [Promise.withResolvers<void>(), Promise.withResolvers<void>(), Promise.withResolvers<void>()] as const;
  let index = 0;
  const { room, frame } = fixture({ async sendSyncAction(_, action) {
    if (action.type !== 'ping') await sends[index++]!.promise;
  } });
  t.after(() => room.close());
  await room.join(group.groupId);
  await frame({ type: 'joined', group });
  const replacement = room.request({ type: 'setQueue', itemIds: ['movie', 'movie', 'extra'], index: 0, position: 0 });
  await flush();
  const extra = { itemId: 'extra', queueId: 'extra-1' };
  const rows = [...queue.entries, extra];
  for (const change of [queue, { ...queue, entries: rows, currentId: rows[1]!.queueId },
    { ...queue, shuffled: true, entries: [entry, extra, { ...extra, queueId: 'extra-2' }] }]) {
    await frame(change);
    assert.equal(room.snapshot().awaiting, 'setQueue');
  }
  await frame({ ...queue, shuffled: true, entries: [...rows].reverse() });
  assert.equal(room.snapshot().awaiting, undefined);
  sends[0].reject(new Error('request'));
  await replacement;
  assert.equal(room.snapshot().error, undefined);
  const seeking = room.request({ type: 'seek', position: 11 });
  await flush();
  await frame({ type: 'command', groupId: group.groupId, operation: 'seek', queueId: entry.queueId,
    atMs: Date.now(), emittedAtMs: Date.now(), position: 40 });
  sends[1].reject(new Error('request'));
  await assert.rejects(seeking, /request/);
  assert.equal(room.snapshot().error, 'request');
  const shuffle = room.request({ type: 'shuffle', enabled: false });
  await flush();
  await frame({ ...queue, prepare: false, shuffled: false });
  sends[2].reject(new Error('unauthorized'));
  await assert.rejects(shuffle, /unauthorized/);
  await flush();
  assert.equal(room.snapshot().error, 'denied');
  assert.equal(room.snapshot().group, undefined);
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
  t.mock.timers.tick(1000); ticket.observe();
  t.mock.timers.tick(1000); ticket.observe(); await flush();
  assert.equal(time, 23.5, 'a sustained difference between the decoder clock and server clock is corrected');
  const readyCount = sent.filter(action => action.type === 'ready').length;
  ticket.command({ ...command, operation: 'play', atMs: 15000, emittedAtMs: 14501 });
  await ticket.reopening(time, true);
  const callsBefore = calls.length;
  t.mock.timers.tick(500); ticket.observe(); await flush();
  assert.equal(calls.length, callsBefore);
  assert.equal(sent.filter(action => action.type === 'ready').length, readyCount, 'the retiring decoder cannot declare the new stream ready');
  ticket.attach({ state: () => ({ time, paused, ended: false }), async pause() { paused = true; }, async play() { paused = false; },
    async seek(position) { time = position; } });
  await flush(); assert.ok(paused);
  assert.equal(sent.at(-1)?.type, 'ready');
  ticket.command({ ...command, operation: 'play', atMs: 16000, emittedAtMs: 15010 });
  ticket.close(); t.mock.timers.tick(3000); await flush();
  assert.ok(paused);
});

test('queue edits wait for matching occurrences, keep the decoder and time out without guessing', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { room, frame, requests } = fixture();
  t.after(() => room.close());
  await room.create('   ');
  assert.ok(!room.snapshot().pending);
  await room.join(group.groupId);
  await frame({ type: 'joined', group });
  await frame(queue);
  const decoder = room.snapshot().playback;
  await room.request({ type: 'select', queueId: 'stale' });
  assert.equal(requests.includes('select'), false);
  await room.request({ type: 'move', queueId: 'occurrence-2', index: 0 });
  assert.equal(room.snapshot().awaiting, 'move');
  assert.equal(room.snapshot().entries[0]?.queueId, entry.queueId);
  await frame({ ...queue, prepare: false, shuffled: true });
  assert.equal(room.snapshot().awaiting, 'move');
  await frame({ ...queue, prepare: false, entries: [...queue.entries].reverse() });
  assert.equal(room.snapshot().awaiting, undefined);
  assert.equal(room.snapshot().playback, decoder);
  assert.equal(room.snapshot().currentId, entry.queueId);
  await room.request({ type: 'select', queueId: 'occurrence-2' });
  assert.equal(room.snapshot().currentId, entry.queueId);
  t.mock.timers.tick(10000);
  assert.equal(room.snapshot().awaiting, undefined);
  assert.equal(room.snapshot().error, 'request');
  assert.equal(room.snapshot().currentId, entry.queueId);
  await room.refresh();
  await frame({ type: 'joined', group });
  await frame({ ...queue, currentId: 'occurrence-2' });
  assert.equal(room.snapshot().currentId, 'occurrence-2');
  assert.equal(room.snapshot().error, undefined);
  assert.ok(!requests.includes('ignoreWait'));
  assert.ok(!decoder?.active);
});

test('a paused group can finish waiting silently and a late roster cannot rewind playback status', async t => {
  const delayed = Promise.withResolvers<SourceSyncGroup>();
  const paused: SourceSyncGroup = { ...group, state: 'paused' };
  let reads = 0;
  const { room, frame } = fixture({ async getSyncGroup() {
    if (++reads === 1) return { ...group, state: 'waiting' as const };
    return reads === 2 ? paused : delayed.promise;
  } });
  t.after(() => room.close());
  await room.join(group.groupId);
  await frame({ type: 'joined', group: paused });
  await frame({ type: 'participants', groupId: group.groupId });
  assert.equal(room.snapshot().group?.state, 'paused');
  await frame(queue);
  const playback = room.snapshot().playback;
  assert.equal(room.snapshot().group?.state, 'waiting');
  await room.request({ type: 'ignoreWait', enabled: true });
  await flush();
  assert.equal(room.snapshot().group?.state, 'paused');
  await frame({ type: 'participants', groupId: group.groupId });
  await frame({ type: 'state', groupId: group.groupId, state: 'playing' });
  delayed.resolve({ ...paused, participants: ['Alice', 'Bob'] });
  await flush();
  assert.equal(room.snapshot().group?.state, 'playing');
  assert.deepEqual(room.snapshot().group?.participants, ['Alice', 'Bob']);
  assert.equal(room.snapshot().playback, playback);
});

test('only reapply an opted-out wait on a confirmed refresh and show a rejected change', async t => {
  const sent: boolean[] = [];
  const { room, frame } = fixture({ async sendSyncAction(_slot, action) {
    if (action.type !== 'ignoreWait') return;
    sent.push(action.enabled);
    if (sent.length > 1) throw new Error('request');
  } });
  t.after(() => room.close());
  await room.join(group.groupId);
  await frame({ type: 'joined', group });
  await room.request({ type: 'ignoreWait', enabled: true });
  assert.ok(room.snapshot().ignoreWait);
  await room.refresh();
  assert.deepEqual(sent, [true]);
  await frame({ type: 'joined', group });
  assert.deepEqual(sent, [true, true]);
  assert.equal(room.snapshot().ignoreWait, false);
  assert.equal(room.snapshot().error, 'request');
  assert.equal(room.snapshot().awaiting, undefined);
});

test('a failed local decoder keeps leave available and a rejoin suggestion requires a current group listing', async t => {
  let exists = true;
  const { room, frame, requests, owned } = fixture({ async listSyncGroups() { return { groups: exists ? [group] : [], canCreate: false }; } });
  t.after(() => room.close());
  await room.join(group.groupId);
  await frame({ type: 'joined', group });
  await frame(queue);
  const playback = room.snapshot().playback!;
  playback.failed('library:unsupported');
  assert.ok(!playback.active && owned());
  assert.equal(room.snapshot().error, 'playback');
  assert.equal(room.snapshot().playbackProblem, 'library:unsupported');
  assert.equal(room.snapshot().group?.groupId, group.groupId);
  assert.equal(room.snapshot().group?.state, 'waiting');
  assert.ok(!requests.includes('leave'));
  await frame({ type: 'error', reason: 'not-member' });
  assert.equal(room.snapshot().playbackProblem, undefined);
  assert.equal(room.snapshot().rejoinAvailable, false);
  await room.list();
  assert.ok(room.snapshot().rejoinAvailable);
  await room.join(group.groupId);
  await frame({ type: 'joined', group });
  await room.disconnect();
  room.notice({ type: 'connected', slotId: room.slotId });
  assert.equal(room.snapshot().rejoinAvailable, false);
  exists = false;
  await room.list();
  assert.equal(room.snapshot().error, 'missing');
  assert.equal(room.snapshot().rejoinId, undefined);
  assert.equal(room.snapshot().rejoinAvailable, false);
});
