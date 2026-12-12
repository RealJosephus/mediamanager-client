import assert from 'node:assert/strict';
import test from 'node:test';
import { createLibraryHub, type LibraryStream } from '../../packages/app-state/src/library.ts';
import { albumOrder, stepMusicQueue, type QueuedTrack } from '../../packages/app-state/src/music.ts';
import { createMusicSessions, musicProfiles } from '../../packages/app-state/src/music-playback.ts';
import type { SourcePlugin } from '../../packages/plugin-sdk/src/index.ts';

const prepared: LibraryStream = { id: 'server-session', url: 'https://audio.example/audio', hasAudio: true,
  audioIndices: [0], audioTracks: [{ index: 0 }], subtitleIndices: [], externalSubtitles: [],
  playMethod: 'DirectPlay', isHls: false, selectedQualityId: 'original', qualities: [{ id: 'original', label: '', original: true }] };
const track = { id: 'song', title: 'The song', position: 0, duration: 4 };

test('disc order is numeric and queue transitions address the particular occurrence of a song', () => {
  const album = [
    { ...track, id: 'd2t1', discNumber: 2, trackNumber: 1 }, { ...track, id: 'd1t10', trackNumber: 10 },
    { ...track, id: 'unindexed' }, { ...track, id: 'd1t2', discNumber: 1, trackNumber: 2 },
  ];
  assert.deepEqual(albumOrder(album).map(item => item.id), ['d1t2', 'd1t10', 'unindexed', 'd2t1']);
  const entries = ['one', 'one', 'two'].map((slotId, key) => ({ slotId, key, track }));
  const queue = { entries, current: 0 };
  const second = stepMusicQueue(queue, 0, 1);
  assert.equal(second.current, 1);
  assert.equal(stepMusicQueue(second, 0, 1), second);
  assert.equal(stepMusicQueue(second, 1, -1).current, 0);
  assert.equal(stepMusicQueue({ entries, current: 2 }, 2, 1).current, undefined);
});

test('music remains bound to its personal slot when item and server playback IDs coincide', async () => {
  const events: string[][] = [];
  const plugin: SourcePlugin = {
    manifest: { id: 'record-collection', slot: 'source', version: '1', name: 'Records', sourceCapabilities: ['music', 'playback'] },
    async connect(values) {
      const name = String(values.username);
      return { serverId: name, serverName: name, userId: name === 'A' ? '0'.repeat(32) : name, playable: true,
        accountKind: name === 'admin' ? 'admin-api-key' : 'user',
        async browseArtists() { return { entries: [], next: null }; }, async browseTracks() { return { entries: [], next: null }; },
        async albumTracks() { return []; },
        async browseAlbums() { events.push([name, 'albums']); return { entries: [], next: null }; },
        async prepareTrack() { events.push([name, 'prepare']); return prepared; },
        async update(id, event) { events.push([name, id, event]); }, async signOut() {} };
    },
  };
  const hub = createLibraryHub([plugin], '1');
  const connect = (username: string) => hub.connectSlot({ pluginId: plugin.manifest.id, values: { username }, deviceId: 'player' });
  const a = await connect('A'), b = await connect('B'), admin = await connect('admin');
  assert.equal(admin.isApiKeyAdmin, true);
  assert.equal(admin.capabilities.includes('music'), false);
  for (const id of [admin.slotId, 'absent']) {
    await assert.rejects(hub.browseArtists('', 0, id), /forbidden/);
    await assert.rejects(hub.browseAlbums('', 0, id), /forbidden/);
    await assert.rejects(hub.browseTracks('', 0, id), /forbidden/);
    await assert.rejects(hub.albumTracks('album', id), /forbidden/);
    await assert.rejects(hub.lyrics(track.id, id), /forbidden/);
    await assert.rejects(hub.prepareTrack(track.id, musicProfiles, id), /forbidden/);
  }
  await hub.browseAlbums('', 0, a.slotId);
  const first = await hub.prepareTrack(track.id, musicProfiles, a.slotId);
  const second = await hub.prepareTrack(track.id, musicProfiles, b.slotId);
  assert.notEqual(first.id, second.id);
  await hub.selectSlot(b.slotId);
  await hub.update(first.id, 'start', 0, false);
  await hub.update(second.id, 'start', 0, false);
  await hub.update(first.id, 'stop', 2, false);
  await hub.release();
  assert.deepEqual(events, [['A', 'albums'], ['A', 'prepare'], ['B', 'prepare'],
    ['A', prepared.id, 'start'], ['B', prepared.id, 'start'], ['A', prepared.id, 'stop'], ['B', prepared.id, 'stop']]);
});

test('a skip during negotiation releases the unused stream before opening the next one', async () => {
  const events: unknown[][] = [];
  const pending = Promise.withResolvers<LibraryStream>(), requested = Promise.withResolvers<void>();
  const open = createMusicSessions({
    async prepareTrack(id, _, slot) {
      events.push(['prepare', slot, id]);
      if (slot === 'one') { requested.resolve(); return pending.promise; }
      return { ...prepared, id: 'second' };
    },
    async update(id, event, time, paused) { events.push([id, event, time, paused]); },
  }, musicProfiles);
  const entry: QueuedTrack = { key: 1, slotId: 'one', track };
  const ended: number[] = [];
  const first = open(entry, key => ended.push(key), assert.fail);
  await requested.promise;
  const stopped = first.stop();
  const second = open({ ...entry, key: 2, slotId: 'two' }, key => ended.push(key), assert.fail);
  pending.resolve(prepared);
  assert.equal(await first.ready, undefined);
  await stopped;
  assert.equal((await second.ready)?.id, 'second');
  first.observe({ time: 4, duration: 4, paused: true, ended: true });
  second.observe({ time: 0, duration: 0, paused: true, ended: false });
  second.observe({ time: 0, duration: 4, paused: false, ended: false });
  second.observe({ time: 2, duration: 4, paused: true, ended: false });
  second.observe({ time: 0, duration: 4, paused: true, ended: true });
  second.observe({ time: 0, duration: 4, paused: true, ended: true });
  await second.stop();
  assert.deepEqual(ended, [2]);
  assert.deepEqual(events, [['prepare', 'one', 'song'], [prepared.id, 'stop', 0, true], ['prepare', 'two', 'song'],
    ['second', 'start', 0, false], ['second', 'progress', 2, true], ['second', 'stop', 4, true]]);
});
