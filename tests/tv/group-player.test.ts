import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate as flush } from 'node:timers/promises';
import { observeGroupPlayer } from '../../apps/tv/group-player.ts';
import { GroupPlayback } from '../../packages/app-state/src/sync-player.ts';
import type { SyncAction, SyncCommand } from '../../packages/plugin-sdk/src/index.ts';

function room() {
  const sent: SyncAction[] = [], failures: string[] = [];
  const entry = { queueId: 'second', itemId: 'one-film' };
  const group = new GroupPlayback(entry, 20, 2, () => 5000, async action => { sent.push(action); },
    () => failures.push('ended'), () => failures.push('failed'));
  const command = (operation: SyncCommand['operation'], position: number) => group.command({
    type: 'command', groupId: 'family', queueId: entry.queueId, atMs: 5000, emittedAtMs: 5000, position, operation,
  });
  return { sent, failures, group, command, player: observeGroupPlayer(group) };
}

function decoder(trackRevision: number) {
  const state = { trackRevision, time: 0, paused: true, ended: false, buffering: false };
  const calls: string[] = [];
  const surface = {
    async setTrackPaused(id: number, paused: boolean) {
      calls.push((paused ? 'pause ' : 'play ') + id);
      if (id !== state.trackRevision) throw Error('Playback changed');
      state.paused = paused;
    },
    async seekTrack(id: number, seconds: number) {
      calls.push('seek ' + id + ' to ' + seconds);
      if (id !== state.trackRevision) return false;
      state.time = seconds;
      return true;
    },
    async playbackState() { return JSON.stringify(state); },
  };
  return { calls, state, surface };
}

test('TV SyncPlay waits for the selected decoder, including after a surface loss', async () => {
  const { sent, failures, group, player, command } = room(), a = decoder(45), b = decoder(46);
  a.state.buffering = true;
  player.observe(a.surface, { ...a.state });
  await flush();
  assert.deepEqual(a.calls, ['seek 45 to 20']);
  assert.deepEqual(sent, [{ type: 'buffering', position: 20, queueId: 'second', playing: false, serverTimeMs: 5000 }]);
  player.observe(a.surface, { ...a.state, trackRevision: undefined, buffering: false });
  command('play', 32);
  await flush();
  assert.equal(sent.length, 1);
  player.observe(b.surface, { ...b.state });
  await flush();
  assert.deepEqual(sent.at(-1), { type: 'ready', position: 32, queueId: 'second', playing: true, serverTimeMs: 5000 });
  group.close();
  await flush();
  assert.deepEqual(a.calls, ['seek 45 to 20']);
  assert.deepEqual(b.calls, ['seek 46 to 32', 'play 46', 'pause 46']);
  assert.deepEqual(failures, []);
});

test('a late clock from an old output cannot end or seek its replacement on the same React view', async () => {
  const { sent, failures, player, command } = room(), { state, surface, calls } = decoder(7);
  const old = Promise.withResolvers<string>();
  const read = surface.playbackState;
  surface.playbackState = () => old.promise;
  player.observe(surface, { ...state });
  await flush();
  assert.deepEqual(calls, ['seek 7 to 20']);
  surface.playbackState = read;
  state.trackRevision = 8;
  state.time = 10;
  player.observe(surface, { ...state });
  command('play', 35);
  old.resolve(JSON.stringify({ trackRevision: 7, time: 35, paused: false, ended: true }));
  await flush();
  assert.deepEqual(calls, ['seek 7 to 20', 'seek 8 to 35', 'play 8']);
  assert.deepEqual(sent, [{ type: 'ready', position: 35, playing: true, queueId: 'second', serverTimeMs: 5000 }]);
  assert.deepEqual(failures, []);
  player.close();
});

test('a decoder change inside a native group command is retried on the next binding, real errors reach the room', async () => {
  const { sent, failures, player, command } = room(), { state, surface, calls } = decoder(3);
  player.observe(surface, { ...state });
  state.trackRevision = 4;
  await flush();
  assert.equal(sent.length, 0);
  assert.deepEqual(calls, ['seek 3 to 20']);
  player.observe(surface, { ...state });
  await flush();
  assert.equal(sent.length, 1);
  state.trackRevision = 5;
  command('play', 20);
  await flush();
  assert.deepEqual(failures, []);
  player.observe(surface, { ...state });
  await flush();
  assert.deepEqual(calls, ['seek 3 to 20', 'seek 4 to 20', 'play 4', 'play 5']);
  surface.setTrackPaused = async () => { throw Error('Native pause failed'); };
  command('pause', 20);
  await flush();
  assert.deepEqual(failures, ['failed']);
  player.close();
});
