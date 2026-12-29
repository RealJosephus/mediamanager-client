import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { createLibraryHub } from '../../packages/app-state/src/library.ts';
import { createRealtimeSockets } from '../../packages/app-state/src/realtime-sockets.ts';
import { openPlaybackReceiver } from '../../packages/app-state/src/playback-receiver.ts';
import { SyncPlayRoom } from '../../packages/app-state/src/sync-play.ts';
import { verifyRemoteSession } from './remote-session.mjs';
import { connectSource as mediaManager } from '../../packages/plugins/source-mediamanager/catalog.mjs';
import { connectSource as jellyfin } from '../../packages/plugins/source-jellyfin/catalog.mjs';
import managerManifest from '../../packages/plugins/source-mediamanager/manifest.json' with { type: 'json' };
import jellyfinManifest from '../../packages/plugins/source-jellyfin/manifest.json' with { type: 'json' };

async function until(description, check) {
  const deadline = Date.now() + 8000;
  while (Date.now() < deadline) { if (await check()) return; await delay(15); }
  assert.fail(description);
}

// Two independent authenticated devices. HTTP, socket ownership, decoding, clock correction and
// scheduling are the production paths. Loss injection discards only an actual HTTP success
// after its corresponding socket update, without synthesizing membership or queue frames.
async function participant(t, address, username, password, manifest, connect) {
  const requests = [];
  let commandHeaders;
  const losses = new Map(), lost = [];
  const hub = createLibraryHub([{ manifest, connect }], '1', { fetchSource: () => async (url, init) => {
    const path = new URL(url).pathname;
    requests.push(path);
    if (path === '/Sessions') commandHeaders = new Headers(init.headers);
    const response = await fetch(url, init);
    const observed = losses.get(path);
    if (!observed || response.status !== 204) return response;
    losses.delete(path);
    await until('confirmed on the socket before losing ' + path, observed);
    lost.push(path);
    throw new TypeError('Connection closed before the HTTP reply');
  } });
  const { slotId } = await hub.connectSlot({ pluginId: manifest.id, deviceId: randomUUID(), values: { address, username, password } });
  const room = new SyncPlayRoom(slotId, hub, async () => () => {});
  const notices = [];
  const sockets = createRealtimeSockets(notice => {
    if (notice.type === 'admin-update') notices.push(notice);
    room.notice(notice);
  });
  const slots = hub.realtimeSlots();
  sockets.replace(slots);
  t.after(async () => { await room.close(); await sockets.close(); await hub.signOut(); });
  await until('socket connected', () => room.snapshot().connected);
  return { room, hub, slotId, requests, lost, lose: (path, observed) => losses.set(path, observed),
    notices,
    watch: (...adminTopics) => sockets.replace(slots.map(slot => ({ ...slot, adminTopics }))),
    async report(event, data) {
      const headers = new Headers(commandHeaders);
      headers.set('Content-Type', 'application/json');
      const result = await fetch(address + '/Sessions/Playing' + event,
        { method: 'POST', headers, body: JSON.stringify(data) });
      assert.equal(result.status, 204);
    },
    async command(session, data) {
      const headers = new Headers(commandHeaders);
      headers.set('Content-Type', 'application/json');
      const result = await fetch(address + '/Sessions/' + session + '/Command',
        { method: 'POST', headers, body: JSON.stringify(data) });
      assert.equal(result.status, 204);
    },
    connect: () => sockets.replace(slots), disconnect: () => sockets.close() };
}

function decoder(room, buffering) {
  const playback = room.snapshot().playback;
  assert.ok(playback);
  let time = playback.position, since, paused = true, ended = false;
  const state = () => ({ time: time + (paused ? 0 : (Date.now() - since) / 1000), paused, ended, buffering });
  playback.attach({ state,
    async pause() { time = state().time; paused = true; },
    async play() { if (paused) { since = Date.now(); paused = false; } },
    async seek(position) { time = position; since = Date.now(); },
  });
  return { state, ready() { buffering = false; playback.observe(); }, end() { ended = true; playback.observe(); } };
}

test('two group players wait, follow scheduled commands and explicitly rejoin over MediaManager HTTP and WebSocket', { timeout: 60000 }, async t => {
  const checkout = process.env.MEDIAMANAGER_SERVER_ROOT;
  assert.ok(checkout && process.env.MEDIAMANAGER_TEST_POSTGRES, 'Set MEDIAMANAGER_SERVER_ROOT and MEDIAMANAGER_TEST_POSTGRES');
  const load = path => import(pathToFileURL(resolve(checkout, path)).href);
  const { createTestRuntime } = await load('tests/helpers/runtime.ts');
  const { createPostgresTestDatabase, dropPostgresTestDatabase } = await load('tests/database/postgres-fixture.ts');
  const { seedPostgresRuntime } = await load('tests/sessions/postgres-seed.ts');
  const database = await createPostgresTestDatabase(null, 'client_groups');
  const root = await mkdtemp(join(tmpdir(), 'mm-sync-play-'));
  let runtime;
  try {
    const seed = JSON.parse(await readFile(resolve(checkout, 'tests/sessions/fixtures/syncplay/seed.json'), 'utf8'),
      (_, value) => value && typeof value === 'object' && '$integer' in value ? BigInt(value.$integer) : value);
    const streams = JSON.parse(await readFile(resolve(checkout, 'tests/library/fixtures/reference-streams.json'), 'utf8'));
    seed.MediaStreamInfos = streams.rows.filter(row => row.StreamIndex <= 3);
    await seedPostgresRuntime(database, seed);
    runtime = await createTestRuntime({ database, serverId: randomUUID().replaceAll('-', ''),
      programDataPath: join(root, 'program'), configurationDirectoryPath: join(root, 'config'),
      configuration: { UICulture: 'en-US', IsStartupWizardCompleted: true }, onError: error => t.diagnostic(String(error)) });
    const address = 'http://127.0.0.1:' + runtime.networkHost.listeners.find(listener => listener.scheme === 'http').port;
    const key = (await runtime.apiKeys.create('Group fixture setup')).AccessToken;
    const provision = (path, body) => fetch(address + path, { method: 'POST', headers: {
      Authorization: 'MediaBrowser Token="' + key + '"', 'Content-Type': 'application/json',
    }, body: JSON.stringify(body) });
    const password = randomUUID();
    const added = await provision('/Users/New', { Name: 'Group viewer', Password: password });
    assert.ok(added.ok);
    const viewer = await added.json();
    assert.equal((await provision('/Users/' + viewer.Id + '/Policy', { ...viewer.Policy, SyncPlayAccess: 'JoinGroups' })).status, 204);
    await t.test('visible administration views share one authenticated socket without forwarding session snapshots', async child => {
      const owner = await participant(child, address, 'CoreFlowAdmin', 'isolated-core-flow-password', managerManifest, mediaManager);
      const directory = await owner.hub.loadAdminView(owner.slotId, 'sessions');
      const activity = await owner.hub.loadAdminView(owner.slotId, 'activity');
      assert.equal(directory.live?.topic, 'sessions');
      assert.equal(activity.live?.topic, 'activity');
      owner.watch(directory.live.topic, activity.live.topic);
      const guest = await participant(child, address, 'Group viewer', password, jellyfinManifest, jellyfin);
      await until('fresh activity and session notifications', () => ['sessions', 'activity'].every(topic =>
        owner.notices.some(event => event.topic === topic)));
      for (const event of owner.notices) assert.deepEqual(event, { type: 'admin-update', slotId: owner.slotId, topic: event.topic });
      assert.ok(guest.hub.realtimeSlots().every(slot => !slot.adminFeeds));
      const byAccount = await owner.hub.loadAdminView(owner.slotId, 'activity', undefined, undefined, undefined, {
        Username: 'Group viewer', HasUserId: 'true', Type: 'AuthenticationSucceeded',
        Order: [{ by: 'Username', direction: 'Ascending' }, { by: 'DateCreated', direction: 'Descending' }],
      });
      assert.equal(byAccount.query.results, 'activity');
      assert.equal(byAccount.canPerformActions, false);
      assert.equal(byAccount.canBrowseDirectories, false);
      assert.match(byAccount.values['event:0'], /Group viewer/);
      assert.doesNotMatch(byAccount.values['event:0'], /CoreFlowAdmin/);
      await assert.rejects(owner.hub.loadAdminView(owner.slotId, undefined, undefined, undefined, 'account', { Username: 'Other' }), /forbidden/);
      const view = await owner.hub.loadAdminView(owner.slotId, 'sessions');
      assert.ok(view.schema.sections.some(section => section.title.includes('Group viewer')));
      owner.watch();
      const active = await owner.hub.loadAdminView(owner.slotId, 'tasks');
      assert.equal(active.live?.topic, 'tasks');
      assert.ok(active.pages.length);
    });
    await t.test('two same-account devices send a version and transport commands through the server', async t => {
      const sender = await participant(t, address, 'Group viewer', password, managerManifest, mediaManager);
      const tv = await participant(t, address, 'Group viewer', password, jellyfinManifest, jellyfin);
      const other = await participant(t, address, 'CoreFlowAdmin', 'isolated-core-flow-password', managerManifest, mediaManager);
      await tv.disconnect();
      const commands = [];
      let state, opening;
      const receiver = openPlaybackReceiver(tv.hub, tv.slotId, value => { state = value; }, async (command, valid) => {
        assert.ok(valid());
        if ((command.type === 'play' || command.type === 'next') && opening) {
          opening.active = valid;
          await opening.gate.promise;
          if (!valid()) return;
        }
        commands.push(command);
      });
      const devices = () => sender.hub.playbackDevices(sender.slotId);
      try {
        receiver.enable(true);
        await until('receiver announced over an authenticated socket', () => state === 'listening');
        await until('sender found the other device', async () => (await devices()).length > 0);
        const [target] = await devices();
        assert.deepEqual(await other.hub.playbackDevices(other.slotId), []);
        assert.deepEqual(await tv.hub.playbackDevices(tv.slotId), []);
        const id = '2'.repeat(32);
        assert.throws(() => sender.hub.playOnDevice(target, { slotId: tv.slotId, id, versionId: id }, 0), /forbidden/);
        await sender.hub.playOnDevice(target, { slotId: sender.slotId, id, versionId: id }, 2.75, { audio: 1, subtitle: -1 });
        await until('receiver got the requested edition', () => commands.length === 1);
        assert.deepEqual(commands[0], { type: 'play', itemId: id, versionId: id, position: 2.75, audio: 1, subtitle: -1 });
        for (const type of ['pause', 'resume', 'stop']) await sender.hub.controlDevice(target, { type });
        await until('receiver decoded transport commands', () => commands.length === 4);
        assert.deepEqual(commands.slice(1), [{ type: 'pause' }, { type: 'resume' }, { type: 'stop' }]);
        const announcements = () => tv.requests.filter(path => path === '/Sessions/Capabilities/Full').length;
        const initial = announcements();
        const tracks = { audio: [2, 7], subtitle: [11, 12] };
        receiver.output({ volume: 52, muted: false }, tracks);
        receiver.output({ volume: 45, muted: true }, tracks);
        await until('live decoder channels published', () => announcements() > initial);
        await sender.command(target.id, { Name: 'SetVolume', Arguments: { Volume: '43' } });
        await sender.command(target.id, { Name: 'Unmute' });
        await until('authenticated sound commands delivered', () => commands.length === 6);
        assert.deepEqual(commands.slice(4), [{ type: 'volume', level: 43 }, { type: 'unmute' }]);
        const audio = Index => sender.command(target.id, { Name: 'SetAudioStreamIndex', Arguments: { Index: String(Index) } });
        const subtitle = Index => sender.command(target.id, { Name: 'SetSubtitleStreamIndex', Arguments: { Index: String(Index) } });
        await audio(3);
        await audio(7);
        await subtitle(2);
        await subtitle(12);
        await subtitle(-1);
        await until('authenticated source track choices delivered', () => commands.length === 9);
        assert.deepEqual(commands.slice(6), [{ type: 'audio-track', index: 7 }, { type: 'subtitle-track', index: 12 },
          { type: 'subtitle-track', index: -1 }]);
        assert.equal(announcements(), initial + 1);
        receiver.output();
        await until('decoder channels withdrawn', () => announcements() === initial + 2);
        await sender.command(target.id, { Name: 'Mute' });
        await audio(7);
        await subtitle(12);
        await sender.hub.controlDevice(target, { type: 'pause' });
        await until('receiver still accepts transport', () => commands.at(-1)?.type === 'pause');
        assert.deepEqual(commands.slice(9), [{ type: 'pause' }]);
        receiver.enable(false);
        await until('background receiver withdrawn', async () => !(await devices()).length);
        await assert.rejects(sender.hub.controlDevice(target, { type: 'resume' }), /device/);
        receiver.enable(true);
        await until('receiver registered again', () => state === 'listening');
        await until('receiver visible again', async () => (await devices()).length === 1);
        for (const replace of [false, true]) {
          const held = { gate: Promise.withResolvers() };
          opening = held;
          const size = commands.length;
          const start = position => sender.hub.playOnDevice(target, { slotId: sender.slotId, id, versionId: id }, position);
          await start(10);
          await until('opening a slow edition', () => held.active?.());
          if (replace) await start(20);
          else await sender.hub.controlDevice(target, { type: 'stop' });
          await until('a later authenticated command cancels the unresolved open', () => !held.active());
          assert.equal(commands.length, size);
          opening = undefined;
          held.gate.resolve();
          await until('only the current request reaches the player', () => commands.length === size + 1);
          assert.equal(commands.at(-1).type, replace ? 'play' : 'stop');
          if (replace) assert.equal(commands.at(-1).position, 20);
        }
        const queue = [0, 1, 2].map(() => ({ Id: id, PlaylistItemId: randomUUID() }));
        const selected = { slotId: sender.slotId, id, versionId: id };
        const order = { slotId: sender.slotId, index: 1, entries: [{ id }, { id, versionId: id }, { id }] };
        const startQueue = value => sender.hub.playOnDevice(target, selected, 0, { audio: 1, subtitle: -1 }, value);
        assert.throws(() => startQueue({ ...order, slotId: tv.slotId }), /forbidden/);
        assert.throws(() => startQueue({ ...order, index: 0 }), /configuration-changed/);
        assert.throws(() => startQueue({ ...order, index: 3 }), /configuration-changed/);
        const beforeQueue = commands.length;
        await startQueue(order);
        await until('the reviewed playlist starts on the second occurrence', () => commands.length === beforeQueue + 1);
        assert.deepEqual(commands.at(-1), { type: 'play', itemId: id, versionId: id, position: 0, audio: 1, subtitle: -1,
          queue: { itemIds: [id, id, id], index: 1 } });
        const playing = { ItemId: id, MediaSourceId: id, PlaySessionId: randomUUID().replaceAll('-', ''),
          PositionTicks: 15000000, CanSeek: true, PlayMethod: 'DirectPlay', NowPlayingQueue: queue,
          PlaylistItemId: queue[1].PlaylistItemId };
        await tv.report('', playing);
        try {
          const size = commands.length;
          const [device] = await devices();
          assert.deepEqual(device.playing.queue, { index: 1, length: 3 });
          const copies = await sender.hub.readDeviceQueue(device);
          assert.equal(copies.entries.length, 3);
          assert.deepEqual([copies.select, copies.move, copies.remove], [undefined, undefined, false]);
          assert.deepEqual([device.playing.repeat, device.playing.shuffled], ['none', false]);
          const reviewed = { ...target, revision: device.playing.revision };
          for (const placement of ['next', 'last']) {
            assert.throws(() => sender.hub.enqueueOnDevice(reviewed, { slotId: tv.slotId, id }, placement), /forbidden/);
            await sender.hub.enqueueOnDevice(reviewed, { slotId: sender.slotId, id }, placement);
          }
          for (const type of ['previous', 'next']) await sender.hub.controlDevice(reviewed, { type });
          await until('queue edits and navigation reach the receiver', () => commands.length === size + 4);
          assert.deepEqual(commands.slice(size), [
            { type: 'enqueue', placement: 'next', itemIds: [id] }, { type: 'enqueue', placement: 'last', itemIds: [id] },
            { type: 'previous' }, { type: 'next' },
          ]);
          playing.PlaylistItemId = queue[2].PlaylistItemId;
          await tv.report('/Progress', playing);
          await assert.rejects(sender.hub.controlDevice(reviewed, { type: 'next' }), /configuration-changed/);
          assert.deepEqual((await devices())[0].playing.queue, { index: 2, length: 3 });
          const end = { ...target, revision: (await devices())[0].playing.revision };
          const modes = [{ type: 'repeat', mode: 'all' }, { type: 'shuffle', enabled: true }];
          for (const command of modes) await sender.hub.controlDevice(end, command);
          await until('queue mode changes reach the original receiver', () => commands.length === size + 6);
          assert.deepEqual(commands.slice(-2), modes);
          await tv.report('/Progress', { ...playing, RepeatMode: 'RepeatAll', PlaybackOrder: 'Shuffle' });
          await assert.rejects(sender.hub.controlDevice(end, { type: 'shuffle', enabled: false }), /configuration-changed/);
          const changed = (await devices())[0].playing;
          assert.deepEqual([changed.repeat, changed.shuffled], ['all', true]);
          const held = { gate: Promise.withResolvers() };
          opening = held;
          const advance = receiver.advance(() => true);
          await until('automatic advance started', () => held.active?.());
          await sender.hub.controlDevice(target, { type: 'stop' });
          await until('incoming stop supersedes automatic advance', () => !held.active());
          held.gate.resolve();
          await advance;
          await until('stop delivered without replaying the old selection', () => commands.length === size + 7);
          assert.equal(commands.at(-1).type, 'stop');
        } finally { await tv.report('/Stopped', playing); }
      } finally { opening?.gate.resolve(); await receiver.close(); }
      await until('closed receiver withdrawn', async () => !(await devices()).length);
    });
    await t.test('a controller reviews duplicate receiver occurrences and sends private edits only to that playback', async t => {
      const connect = () => participant(t, address, 'Group viewer', password, managerManifest, mediaManager);
      const sender = await connect(), tv = await connect();
      await tv.disconnect();
      const commands = [];
      let state;
      const receiver = openPlaybackReceiver(tv.hub, tv.slotId, value => { state = value; }, async (command, valid) => {
        assert.ok(valid());
        commands.push(command);
      });
      const id = '2'.repeat(32);
      const queue = [0, 1, 2].map(() => ({ Id: id, PlaylistItemId: randomUUID() }));
      const playing = { ItemId: id, MediaSourceId: id, PlaySessionId: randomUUID().replaceAll('-', ''),
        PositionTicks: 15000000, CanSeek: true, PlayMethod: 'DirectPlay', NowPlayingQueue: queue,
        PlaylistItemId: queue[1].PlaylistItemId };
      try {
        receiver.enable(true);
        await until('queue receiver connected', () => state === 'listening');
        assert.ok(tv.requests.includes('/emby/Sessions/Capabilities/Full'));
        await tv.hub.playbackDevices(tv.slotId);
        await tv.report('', playing);
        const review = async () => {
          const [device] = await sender.hub.playbackDevices(sender.slotId);
          const result = await sender.hub.readDeviceQueue(device);
          assert.deepEqual([result.index, result.entries.length, result.select, result.move, result.remove],
            [1, 3, 'direct', 'direct', true]);
          assert.equal(new Set(result.entries.map(entry => entry.queueId)).size, 3);
          for (const entry of queue) assert.ok(!JSON.stringify(result).includes(entry.PlaylistItemId));
          return result;
        };
        const initial = await review();
        const select = { type: 'select-entry', queueId: initial.entries[2].queueId };
        await sender.hub.editDeviceQueue(initial, select);
        await assert.rejects(sender.hub.editDeviceQueue(initial, select), /configuration-changed/);
        const move = await review();
        await sender.hub.editDeviceQueue(move, { type: 'move-entry', queueId: move.entries[2].queueId, index: 0 });
        const remove = await review();
        await sender.hub.editDeviceQueue(remove, { type: 'remove-entries',
          queueIds: [remove.entries[0].queueId, remove.entries[2].queueId] });
        await until('ordered commands on the receiver socket', () => commands.length === 3);
        assert.deepEqual(commands, [
          { type: 'select-entry', queueId: queue[2].PlaylistItemId },
          { type: 'move-entry', queueId: queue[2].PlaylistItemId, index: 0 },
          { type: 'remove-entries', queueIds: [queue[0].PlaylistItemId, queue[2].PlaylistItemId] },
        ]);
        const stale = await review();
        queue.reverse();
        await tv.report('/Progress', playing);
        await assert.rejects(sender.hub.editDeviceQueue(stale, { type: 'select-entry', queueId: stale.entries[0].queueId }),
          /configuration-changed/);
        await tv.report('/Stopped', playing);
        assert.equal(commands.length, 3);
      } finally { await receiver.close(); }
    });
    await t.test('the administration workspace controls playback, sound and tracks on a live session', async t => {
      const username = 'CoreFlowAdmin', password = 'isolated-core-flow-password';
      const { hub, slotId } = await participant(t, address, username, password, managerManifest, mediaManager);
      const itemId = '2'.repeat(32);
      await verifyRemoteSession(t, { root: new URL(address), kind: 'mediamanager', plugin: { connectSource: mediaManager },
        username, password, itemId, sourceId: itemId,
        remoteController: {
          listPlaybackDevices: () => hub.playbackDevices(slotId),
          sendDeviceCommand: (id, command, revision) => hub.controlDevice({ slotId, id, revision }, command),
        },
        load: () => hub.loadAdminView(slotId, 'sessions'),
        perform: (view, key, values) => hub.performAdminAction(slotId, view.revision, key, values) });
    });
    await t.test('server session lifecycle', async t => {
      const a = await participant(t, address, 'CoreFlowAdmin', 'isolated-core-flow-password', managerManifest, mediaManager);
      const b = await participant(t, address, 'Group viewer', password, jellyfinManifest, jellyfin);
      assert.equal((await b.room.list()).canCreate, false);
      await a.room.create('Film night');
      await until('create confirmed by socket', () => a.room.snapshot().group);
      const id = a.room.snapshot().group.groupId;
      assert.ok((await b.room.list()).groups.some(group => group.groupId === id));
      await b.room.join(id);
      await until('both members visible', () => b.room.snapshot().group?.groupId === id && a.room.snapshot().group?.participants.length === 2);
      const itemId = '2'.repeat(32);
      await a.room.request({ type: 'setQueue', itemIds: [itemId, itemId], index: 0, position: 3 });
      await until('both received queue', () => a.room.snapshot().playback && b.room.snapshot().playback);
      const [first, second] = a.room.snapshot().entries;
      assert.deepEqual(b.room.snapshot().entries, [first, second]);
      assert.equal(first.itemId, second.itemId);
      assert.notEqual(first.queueId, second.queueId);
      const pa = decoder(a.room, false), pb = decoder(b.room, true);
      await until('decoder readiness and buffering reached server', () => a.requests.includes('/SyncPlay/Ready') && b.requests.includes('/SyncPlay/Buffering'));
      assert.equal((await a.hub.getSyncGroup(a.slotId, id)).state, 'waiting');
      assert.ok(pa.state().paused && pb.state().paused);
      pb.ready();
      await until('both scheduled players start', () => !pa.state().paused && !pb.state().paused);
      assert.ok(Math.abs(pa.state().time - pb.state().time) < 0.3);
      await b.room.request({ type: 'pause' });
      await until('shared pause', () => pa.state().paused && pb.state().paused);
      await b.room.request({ type: 'seek', position: 11 });
      await until('both players seek and acknowledge readiness', () => pa.state().time === 11 && pb.state().time === 11 && a.room.snapshot().group.state === 'paused');
      await a.room.request({ type: 'play' });
      await until('both playing before EOF', () => !pa.state().paused && !pb.state().paused);
      const preparations = [a, b].map(({ room }) => room.snapshot().playback.revision);
      pa.end(); pb.end();
      await until('both concurrent EOF selections converge on the second occurrence', () => [a, b].every(({ room }, i) =>
        room.snapshot().currentId === second.queueId && room.snapshot().playback.revision === preparations[i] + 2));
      const next = decoder(a.room, false);
      await b.disconnect();
      await until('disconnect releases the waiting player', () => b.room.snapshot().rejoinId === id && !next.state().paused);
      b.connect();
      await until('socket restored', () => b.room.snapshot().connected);
      assert.equal(b.room.snapshot().group, undefined);
      assert.equal(b.requests.filter(path => path === '/SyncPlay/Join').length, 1);
      b.lose('/SyncPlay/Join', () => b.room.snapshot().group?.groupId === id);
      await b.room.join(id);
      await until('explicit join restores the selected occurrence', () => b.room.snapshot().currentId === second.queueId);
      assert.deepEqual(b.lost, ['/SyncPlay/Join']);
      assert.equal(b.requests.filter(path => path === '/SyncPlay/Join').length, 2);
      assert.equal(b.room.snapshot().error, undefined);
      decoder(b.room, false);
      a.lose('/SyncPlay/RemoveFromPlaylist', () => a.room.snapshot().entries.length === 1);
      await a.room.request({ type: 'remove', queueId: first.queueId });
      await until('only one duplicate removed', () => b.room.snapshot().entries.length === 1 && b.room.snapshot().currentId === second.queueId);
      assert.deepEqual(a.lost, ['/SyncPlay/RemoveFromPlaylist']);
      assert.equal(a.requests.filter(path => path === '/SyncPlay/RemoveFromPlaylist').length, 1);
      assert.equal(a.room.snapshot().error, undefined);
      assert.equal(a.room.snapshot().awaiting, undefined);
      await a.room.leave();
      await b.disconnect();
      await until('last socket destroys the group', async () => !(await a.room.list()).groups.some(group => group.groupId === id));
      b.connect();
      await until('last member reconnected', () => b.room.snapshot().connected);
      await b.room.join(id);
      await until('missing group reported by socket despite HTTP 204', () => b.room.snapshot().error === 'missing');
      assert.equal(b.room.snapshot().rejoinId, undefined);
    });
  } finally {
    try { await runtime?.close(); } finally {
      try { await dropPostgresTestDatabase(database); } finally { await rm(root, { recursive: true, force: true }); }
    }
  }
});
