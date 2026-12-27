import assert from 'node:assert/strict';
import test from 'node:test';
import { createLibraryHub, type LibraryStream } from '../../packages/app-state/src/library.ts';
import { albumOrder, musicDestination, stepMusicQueue, type QueuedTrack } from '../../packages/app-state/src/music.ts';
import { musicGainDb, musicSuccessor, alignMusicDecoder, createMusicSessions, musicProfiles, musicTrackClock } from '../../packages/app-state/src/music-playback.ts';
import { ReceivedAudio } from '../../packages/app-state/src/playback-receiver.ts';
import type { SourcePlugin } from '../../packages/plugin-sdk/src/index.ts';
import type { ConnectionSlot } from '../../packages/host-core/src/index.ts';

test('sending music binds the chosen queue occurrence without forwarding another account or a stale order', async () => {
  const source: ConnectionSlot = { slotId: 'owner', serverId: 'server', serverName: 'Library', deviceId: 'phone',
    pluginId: 'source-music', capabilities: ['devicePlayback', 'audioCasting', 'music'], playable: true, isApiKeyAdmin: false, enabled: true };
  const track = { id: 'song', title: 'Rondo', artist: 'Trio', duration: 300, position: 10 };
  const item = { ...track, kind: 'track' as const, queueSlot: source.slotId, queueId: 2 };
  const entries = [1, 2].map(key => ({ key, track, slotId: source.slotId, mediaSourceId: 'edition-' + key }));
  let valid = true;
  const order = { entries, index: 1, unchanged: () => valid };
  const destination = musicDestination(source, item, 28.5, 'edition-2', order);
  assert.equal(destination.resume, 28.5);
  const { selection } = destination;
  assert.ok(selection.allowIndividualPlayback && selection.preparePlaylist);
  assert.equal(selection.media, 'audio');
  assert.equal(selection.versionId, 'edition-2');
  assert.deepEqual(await selection.preparePlaylist(() => true), { slotId: 'owner', index: 1,
    entries: [{ id: 'song', versionId: 'edition-1' }, { id: 'song', versionId: 'edition-2' }] });
  valid = false;
  await assert.rejects(selection.preparePlaylist(() => true), /configuration-changed/);
  assert.equal(await selection.preparePlaylist(() => false), undefined);
  const mixed = musicDestination(source, item, 0, 'edition-2', { ...order, entries: [{ ...entries[0]!, slotId: 'guest' }, entries[1]!] });
  assert.equal(mixed.selection.preparePlaylist, undefined);
  assert.throws(() => musicDestination(source, item, 0, undefined, { ...order, index: 0 }), /configuration-changed/);
  assert.throws(() => musicDestination({ ...source, isApiKeyAdmin: true }, item, 0), /forbidden/);
  assert.throws(() => musicDestination(source, { ...item, queueSlot: 'other' }, 0), /forbidden/);
});

test('a progressive audio seek waits for cached packets and never resumes a replaced decoder', async () => {
  const initial = { time: 0, trackRevision: 42, paused: true };
  const seeks: number[] = [];
  let reads = 0;
  const aligned = await alignMusicDecoder(3.5, initial, () => true, async at => { seeks.push(at); },
    async () => ({ ...initial, time: ++reads >= 5 ? 3.5 : 0, buffering: reads === 2 }), async () => {});
  assert.equal(aligned.time, 3.5);
  assert.deepEqual(seeks, [3.5, 3.5]);
  await assert.rejects(alignMusicDecoder(3.5, initial, () => true, async () => {},
    async () => ({ ...initial, trackRevision: 43, time: 3.5 }), async () => {}), /playback/);
  for (const [trackRevision, error, expected] of [[42, 'media-http-500', 'media-http-500'],
    [42, 'private reason', 'playback'], [43, 'media-http-500', 'playback']] as const) {
    await assert.rejects(alignMusicDecoder(3.5, initial, () => true, async () => {},
      async () => ({ ...initial, trackRevision, error }), async () => {}), { message: expected });
  }
});

const prepared: LibraryStream = { id: 'server-session', url: 'https://audio.example/audio', hasAudio: true,
  audioIndices: [0], audioTracks: [{ index: 0 }], subtitleIndices: [], externalSubtitles: [],
  playMethod: 'DirectPlay', isHls: false, selectedQualityId: 'original', qualities: [{ id: 'original', label: '', original: true }] };
const track = { id: 'song', title: 'The song', position: 0, duration: 4 };

test('a received recording reports the current occurrence while paused and retires its decoder exactly once', async () => {
  const queue = { entries: [{ itemId: track.id, queueId: 'earlier' },
    { itemId: track.id, queueId: 'selected', versionId: 'private' }], index: 1 };
  const states: unknown[] = [], commands: string[] = [];
  const clip = new ReceivedAudio({ kind: 'audio', slotId: 'owner', track, versionId: 'private' }, 1.5, queue,
    { output() {}, savedSound: () => undefined, async advance() { assert.fail(); } }, () => assert.fail());
  await clip.send({ type: 'pause' }, () => true);
  await clip.send({ type: 'resume' }, () => false);
  clip.attach({ apply(command) { commands.push(command.type); } });
  const session = createMusicSessions({
    async prepareTrack(id, _, slot, options) {
      assert.equal(slot, 'owner');
      assert.equal(id, track.id);
      assert.equal(options?.positionMs, 1500);
      assert.equal(options?.mediaSourceId, 'private');
      return prepared;
    },
    async update(_id, event, position, paused, _tracks, ended, _duration, output) {
      states.push([event, position, paused, ended, output?.volume, output?.muted, output?.queue?.index,
        output?.queue?.entries.map(item => item.queueId), output?.queue?.repeat]);
      assert.doesNotMatch(JSON.stringify(output), /private/);
    },
  }, musicProfiles, clip)(clip.entry, () => assert.fail(), () => assert.fail(), clip.position);
  await session.ready;
  clip.updateLevels({ volume: 42, muted: false });
  const clock = { time: 1.5, duration: 4, paused: false, ended: false };
  session.observe(clock);
  session.observe({ ...clock, paused: true, time: 2 });
  clip.change({ index: 0, entries: [queue.entries[1]!], repeat: 'all' });
  clip.updateLevels({ volume: 25, muted: true });
  await Promise.all([clip.stop(), clip.stop(), session.stop()]);
  clip.change(queue);
  await clip.send({ type: 'resume' }, () => true);
  assert.deepEqual(commands, ['pause']);
  assert.deepEqual(states, [
    ['start', 1.5, false, false, 42, false, 1, ['earlier', 'selected'], undefined],
    ['progress', 2, true, false, 42, false, 1, ['earlier', 'selected'], undefined],
    ['progress', 2, true, false, 42, false, 0, ['selected'], 'all'],
    ['progress', 2, true, false, 25, true, 0, ['selected'], 'all'],
    ['stop', 2, true, false, 25, true, 0, ['selected'], 'all'],
  ]);
});

test('normalization bounds source gains and respects linear sample peaks', () => {
  assert.equal(musicGainDb({}), 0);
  assert.equal(musicGainDb({ replayGainDb: NaN }), 0);
  assert.equal(musicGainDb({ replayGainDb: -55 }), -24);
  assert.equal(musicGainDb({ replayGainDb: 37 }), 24);
  assert.equal(musicGainDb({ replayGainDb: -4, peak: 0.1 }), -4);
  const amplitude = 10 ** (musicGainDb({ replayGainDb: 12, peak: 0.9 }) / 20) * 0.9;
  assert.ok(Math.abs(amplitude - 0.98) < 1e-6);
});

test('native prefetch follows queue occurrences, retracts removed streams and hands over only on a matching revision', async () => {
  const song = (key: number) => ({ key, track, slotId: 'account-' + key });
  const a = song(1), b = { ...song(2), mediaSourceId: 'live-edition' }, c = song(3);
  const state = { entries: [a, b, c], current: a.key, ready: true, position: 0, storageError: false, retryingStorage: false, attached: true };
  const writes: unknown[] = [], events: unknown[] = [];
  const open = createMusicSessions({
    async prepareTrack(_, __, slot, options) {
      assert.equal(options?.prefetch, true);
      assert.equal(options?.mediaSourceId, slot === b.slotId ? 'live-edition' : undefined);
      events.push(['reserve', slot]);
      return { ...prepared, id: slot, url: 'https://example.test/' + slot,
        sourcePluginId: slot === b.slotId ? 'source-emby' : 'source-jellyfin' };
    },
    async update(id, event) { events.push([event, id]); },
  }, musicProfiles);
  let notify = () => {};
  const queue = musicSuccessor(a, { snapshot: () => state, subscribe(listener) { notify = listener; return () => {}; } },
    next => open(next, () => assert.fail('Unexpected end of queued track'), assert.fail, 0, undefined, true), unused => { void unused.stop(); },
    next => { events.push(['promote', next.entry.key]); }, assert.fail);
  const clock = { trackRevision: 11, paused: false, ended: false, time: 1, duration: 4 };
  const write = async (id: number, url: string, _gain: number, _upcoming?: unknown, pluginId?: string) => {
    writes.push([id, url, pluginId]);
  };
  assert.equal(queue.advance(clock, write), false);
  await new Promise(resolve => setImmediate(resolve));
  state.entries = [a, c];
  notify();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(writes, [[11, '', undefined], [11, 'https://example.test/account-2', 'source-emby'],
    [11, '', undefined], [11, 'https://example.test/account-3', 'source-jellyfin']]);
  assert.equal(queue.advance({ ...clock, trackRevision: 12, musicFrom: 11 }, write), true);
  queue.close();
  assert.deepEqual(events, [['reserve', b.slotId], ['stop', b.slotId], ['reserve', c.slotId], ['promote', c.key]]);
});

test('a queued prefetch cannot submit a retired URL after an earlier decoder call returns', async () => {
  for (const change of ['remove', 'sleep', 'replace', 'close', 'reject', 'revoke', 'revoke-queued']) {
    const guest = new AbortController();
    const active = { key: 1, track, slotId: 'owner' }, candidate = { key: 2, track, slotId: 'guest' };
    const third = { key: 3, track, slotId: 'owner' };
    let sleeping = false, notify = () => {}, reservations = 0;
    const state = { entries: [active, candidate, third], current: active.key, attached: true, ready: true,
      storageError: false, retryingStorage: false, position: 0 };
    const pending = Promise.withResolvers<void>(), writes: Array<[number, string]> = [], stops: string[] = [];
    const open = createMusicSessions({
      async prepareTrack() {
        const id = 'reservation-' + ++reservations;
        return { ...prepared, id, url: 'https://example.test/' + id, accessSignal: guest.signal };
      },
      async update(id, event) { assert.equal(event, 'stop'); stops.push(id); },
    }, musicProfiles);
    const queue = musicSuccessor(active, {
      snapshot: () => ({ ...state, sleep: sleeping ? { preset: 'track' as const } : undefined }),
      subscribe(listener) { notify = listener; return () => {}; },
    }, item => open(item, () => assert.fail('Unexpected end'), assert.fail, 0, undefined, true),
    session => { void session.stop(); }, () => assert.fail('Unexpected promotion'), assert.fail);
    const write = async (id: number, url: string) => {
      writes.push([id, url]);
      if (writes.length === 1) await pending.promise;
      if (url && change === 'reject') throw Error('Lost bridge acknowledgement');
    };
    const clock = { trackRevision: 11, paused: false, ended: false, time: 1, duration: 4 };
    assert.equal(queue.advance(clock, write), false);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(reservations, 1);
    if (change === 'remove') state.entries = [active, third];
    if (change === 'sleep') sleeping = true;
    if (change === 'replace') queue.advance({ ...clock, trackRevision: 12 }, write);
    if (change === 'close') queue.close();
    if (change === 'revoke') guest.abort();
    notify();
    pending.resolve();
    await new Promise(resolve => setImmediate(resolve));
    if (change === 'revoke-queued') guest.abort();
    notify();
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(stops, ['reservation-1'], change);
    const initial: [number, string] = [11, ''];
    const replacement = 'https://example.test/reservation-2';
    assert.deepEqual(writes, change === 'replace' ? [initial, [12, ''], [12, replacement]]
      : change === 'remove' ? [initial, [11, replacement]]
      : change === 'reject' || change === 'revoke-queued' ? [initial, [11, 'https://example.test/reservation-1'], [11, '']]
      : [initial], change);
    queue.close();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(stops.length, reservations);
  }
});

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
    manifest: { id: 'record-collection', slot: 'source', version: '1', name: 'Records', sourceCapabilities: ['music', 'instantMix', 'musicGenres', 'playback'] },
    async connect(values) {
      const name = String(values.username);
      return { serverId: name, serverName: name, userId: name === 'A' ? '0'.repeat(32) : name, playable: true,
        accountKind: name === 'admin' ? 'admin-api-key' : 'user',
        async browseArtists() { return { entries: [], next: null }; }, async browseTracks() { return { entries: [], next: null }; },
        async albumTracks() { return []; },
        async instantMix(seed) { events.push([name, 'mix', seed]); return [track]; },
        async browseMusicGenres() { return { entries: [{ id: 'genre', title: name }], next: null }; },
        async browseGenreTracks(genre) { return { entries: [{ ...track, title: genre + name }], next: null }; },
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
    await assert.rejects(hub.browseMusicGenres('', 0, id), /forbidden/);
    await assert.rejects(hub.browseGenreTracks('genre', '', 0, id), /forbidden/);
    await assert.rejects(hub.browseAlbums('', 0, id), /forbidden/);
    await assert.rejects(hub.browseTracks('', 0, id), /forbidden/);
    await assert.rejects(hub.albumTracks('album', id), /forbidden/);
    await assert.rejects(hub.instantMix('album', id), /forbidden/);
    await assert.rejects(hub.lyrics(track.id, id), /forbidden/);
    await assert.rejects(hub.prepareTrack(track.id, musicProfiles, id), /forbidden/);
  }
  await hub.browseAlbums('', 0, a.slotId);
  assert.ok(a.capabilities.includes('instantMix') && !admin.capabilities.includes('instantMix'));
  assert.ok(a.capabilities.includes('musicGenres') && !admin.capabilities.includes('musicGenres'));
  assert.equal((await hub.browseMusicGenres('', 0, a.slotId)).entries[0]?.title, 'A');
  assert.equal((await hub.browseGenreTracks('genre', '', 0, b.slotId)).entries[0]?.title, 'genreB');
  assert.deepEqual(await hub.instantMix('artist', a.slotId), [track]);
  assert.deepEqual(await hub.instantMix('artist', b.slotId), [track]);
  const first = await hub.prepareTrack(track.id, musicProfiles, a.slotId);
  const second = await hub.prepareTrack(track.id, musicProfiles, b.slotId);
  assert.notEqual(first.id, second.id);
  await hub.selectSlot(b.slotId);
  await hub.update(first.id, 'start', 0, false);
  await hub.update(second.id, 'start', 0, false);
  await hub.update(first.id, 'stop', 2, false);
  await hub.release();
  assert.deepEqual(events, [['A', 'albums'], ['A', 'mix', 'artist'], ['B', 'mix', 'artist'], ['A', 'prepare'], ['B', 'prepare'],
    ['A', prepared.id, 'start'], ['B', prepared.id, 'start'], ['A', prepared.id, 'stop'], ['B', prepared.id, 'stop']]);
});

test('audiobook capabilities require the music session and a duplicate reservation cannot stop the audible book', async () => {
  const events: string[][] = [];
  let reservation = prepared.id;
  const plugin: SourcePlugin = {
    manifest: { id: 'listening', slot: 'source', version: '1', name: 'Listening', sourceCapabilities: ['playback', 'audiobooks', 'music', 'instantMix', 'musicGenres'] },
    async connect({ username }) {
      const account = String(username);
      const empty = async () => ({ entries: [], next: null });
      return { serverId: account, serverName: account, userId: account, playable: true,
        accountKind: account === 'admin' ? 'admin-api-key' : 'user',
        browseArtists: empty, browseAlbums: empty, browseTracks: empty, browseAudiobooks: empty, browseMusicGenres: empty,
        ...(account === 'partial' ? {} : { async albumTracks() { return []; } }),
        async prepareTrack() { return prepared; },
        async prepareNextTrack() { return { ...prepared, id: reservation,
          segments: [{ kind: 'intro', start: 4, end: reservation === 'invalid' ? NaN : 16 }],
          segmentSettings: { introSkip: 'ask' } }; },
        async update(id, event) { events.push([id, event]); }, async signOut() {} };
    },
  };
  const hub = createLibraryHub([plugin], '1');
  const connect = (username: string) => hub.connectSlot({ pluginId: plugin.manifest.id, values: { username }, deviceId: 'player' });
  for (const username of ['admin', 'partial']) {
    const slot = await connect(username);
    assert.ok(!slot.capabilities.includes('audiobooks') && !slot.capabilities.includes('music'));
    await assert.rejects(hub.browseAudiobooks('', 0, slot.slotId), username === 'admin' ? /forbidden/ : /unsupported/);
  }
  const listener = await connect('reader');
  assert.ok(listener.capabilities.includes('audiobooks'));
  assert.ok(!listener.capabilities.includes('instantMix'));
  assert.ok(!listener.capabilities.includes('musicGenres'));
  await assert.rejects(hub.browseMusicGenres('', 0, listener.slotId), /unsupported/);
  await assert.rejects(hub.instantMix('artist', listener.slotId), /unsupported/);
  assert.deepEqual(await hub.browseAudiobooks('', 0, listener.slotId), { entries: [], next: null });
  const playing = await hub.prepareTrack(track.id, musicProfiles, listener.slotId);
  await hub.update(playing.id, 'start', 1, false);
  const reserve = () => hub.prepareTrack(track.id, musicProfiles, listener.slotId, { positionMs: 0, prefetch: true });
  await assert.rejects(reserve(), /response/);
  reservation = ' ';
  await assert.rejects(reserve(), /response/);
  reservation = 'invalid';
  await assert.rejects(reserve(), /request/);
  reservation = 'distinct';
  const next = await reserve();
  assert.deepEqual(next.segments, [{ kind: 'intro', start: 4, end: 16 }]);
  assert.deepEqual(next.segmentSettings, { introSkip: 'ask' });
  await hub.update(next.id, 'stop', 0, true);
  await hub.update(playing.id, 'progress', 2, false);
  await hub.release();
  assert.deepEqual(events, [[prepared.id, 'start'], ['invalid', 'stop'], ['distinct', 'stop'], [prepared.id, 'progress'], [prepared.id, 'stop']]);
});

test('a provider owns its time range and a lost decoder clock cannot reset the last position on stop', async () => {
  const calls: unknown[] = [];
  const plugin: SourcePlugin = {
    manifest: { id: 'listening', slot: 'source', version: '1', name: 'Listening', sourceCapabilities: ['playback', 'music'] },
    async connect() {
      const empty = async () => ({ entries: [], next: null });
      return { serverId: 's', serverName: 'Server', userId: 'person', playable: true,
        browseArtists: empty, browseAlbums: empty, browseTracks: empty, async albumTracks() { return []; },
        async prepareTrack(_, __, options) {
          calls.push(['open', options]);
          return { ...prepared, timelineStartMs: options?.positionMs };
        },
        async update(_, event, time) { calls.push([event, time]); }, async signOut() {} };
    },
  };
  const hub = createLibraryHub([plugin], '1');
  const { slotId } = await hub.connectSlot({ pluginId: plugin.manifest.id, values: {}, deviceId: 'player' });
  const positionMs = 1_000_000_000_000;
  for (const invalid of [NaN, Infinity, -1, 2 ** 53]) {
    await assert.rejects(hub.prepareTrack('id', musicProfiles, slotId, { positionMs: invalid }), /request/);
    await assert.rejects(hub.prepareTrack('id', musicProfiles, slotId, { positionMs, trackDurationMs: invalid }), /request/);
  }
  const stream = await hub.prepareTrack('id', musicProfiles, slotId, { positionMs, trackDurationMs: positionMs + 9000,
    qualityId: 'original', preferredTier: 'low' });
  assert.equal(stream.timelineStartMs, positionMs);
  const seconds = positionMs / 1000;
  await hub.update(stream.id, 'start', seconds, false);
  await hub.update(stream.id, 'progress', seconds + 0.125, false);
  for (const invalid of [NaN, -1, Infinity, 2 ** 53]) await assert.rejects(hub.update(stream.id, 'progress', invalid, false), /request/);
  await hub.update(stream.id, 'stop', NaN, true);
  await hub.release();
  assert.deepEqual(calls, [
    ['open', { positionMs, trackDurationMs: positionMs + 9000, qualityId: 'original' }],
    ['start', seconds], ['progress', seconds + 0.125], ['stop', seconds + 0.125],
  ]);
});

test('restoring and reserving music requests the saved edition and releases a substituted session only', async () => {
  const calls: unknown[] = [];
  let serial = 0;
  const plugin: SourcePlugin = {
    manifest: { id: 'listening', slot: 'source', version: '1', name: 'Listening', sourceCapabilities: ['playback', 'music'] },
    async connect() {
      const empty = async () => ({ entries: [], next: null });
      return { serverId: 's', serverName: 'Server', userId: 'person', playable: true,
        browseArtists: empty, browseAlbums: empty, browseTracks: empty, async albumTracks() { return []; },
        async prepareTrack(_, __, options) {
          calls.push(['open', options?.mediaSourceId, options?.positionMs]);
          return { ...prepared, id: 'active', mediaSourceId: 'studio' };
        },
        async prepareNextTrack(_, __, options) {
          calls.push(['reserve', options?.mediaSourceId, options?.positionMs]);
          return { ...prepared, id: 'reserved-' + ++serial, mediaSourceId: serial === 1 ? 'other' : 'live' };
        },
        async update(id, event) { calls.push([id, event]); }, async signOut() {} };
    },
  };
  const hub = createLibraryHub([plugin], '1');
  const { slotId } = await hub.connectSlot({ pluginId: plugin.manifest.id, values: {}, deviceId: 'player' });
  const open = createMusicSessions(hub, musicProfiles);
  const active = open({ key: 1, slotId, track, mediaSourceId: 'studio' }, () => assert.fail(), assert.fail, 2.5);
  const first = (await active.ready)!;
  await hub.update(first.id, 'start', 2.5, false);
  const reserve = () => open({ key: 2, slotId, track, mediaSourceId: 'live' }, () => assert.fail(), assert.fail, 0, undefined, true);
  await assert.rejects(reserve().ready, /response/);
  await hub.update(first.id, 'progress', 3, false);
  const successor = reserve();
  assert.equal((await successor.ready)?.mediaSourceId, 'live');
  await successor.stop();
  await active.stop();
  assert.deepEqual(calls, [
    ['open', 'studio', 2500], ['active', 'start'], ['reserve', 'live', 0], ['reserved-1', 'stop'],
    ['active', 'progress'], ['reserve', 'live', 0], ['reserved-2', 'stop'], ['active', 'stop'],
  ]);
  await hub.release();
});

test('music quality retains edition, position and pause across an ordered stop and trimmed stream open', async () => {
  const events: unknown[][] = [];
  const hold = Promise.withResolvers<void>();
  const open = createMusicSessions({
    async prepareTrack(id, _, slot, options) {
      events.push(['prepare', slot, id, options]);
      return options?.qualityId ? { ...prepared, id: 'encoded', playMethod: 'Transcode', timelineStartMs: options.positionMs } : prepared;
    },
    async update(id, event, time, paused) {
      events.push([id, event, time, paused]);
      if (event === 'stop') await hold.promise;
    },
  }, musicProfiles);
  const entry: QueuedTrack = { key: 1, slotId: 'one', track };
  const first = open(entry, () => assert.fail(), assert.fail);
  await first.ready;
  first.observe({ time: 1, duration: 4, paused: false, ended: false });
  first.observe({ time: 2.125, duration: 4, paused: true, ended: false });
  const stopping = first.stop();
  const next = open(entry, () => assert.fail(), assert.fail, 2.125, { qualityId: 'low', mediaSourceId: 'edition' });
  assert.equal(events.filter(event => event[0] === 'prepare').length, 1);
  hold.resolve();
  await stopping;
  const stream = (await next.ready)!;
  assert.deepEqual(events.slice(-2), [[prepared.id, 'stop', 2.125, true],
    ['prepare', 'one', track.id, { qualityId: 'low', mediaSourceId: 'edition', positionMs: 2125, trackDurationMs: 4000 }]]);
  const position = musicTrackClock({ time: 0.5, paused: false, duration: 1.875, ended: false }, stream, 4);
  assert.equal(position.time, 2.625);
  assert.equal(position.duration, 4);
  next.observe(position);
  await next.stop();
  assert.deepEqual(events.slice(-2), [['encoded', 'start', 2.625, false], ['encoded', 'stop', 2.625, false]]);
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
