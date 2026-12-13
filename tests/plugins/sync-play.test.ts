import assert from 'node:assert/strict';
import test from 'node:test';
import { createLibraryHub } from '../../packages/app-state/src/library.ts';
import { HOST_PLAYBACK_MIME_TYPES } from '../../apps/web/src/playback-probe.ts';
import { createMemoryBackend, createScopedStorage, type SourcePlugin, type SourceSession } from '../../packages/plugin-sdk/src/index.ts';
import { connectSource as manager, restoreSource as restoreManager } from '../../packages/plugins/source-mediamanager/catalog.mjs';
import { connectSource as jellyfin, restoreSource as restoreJellyfin } from '../../packages/plugins/source-jellyfin/catalog.mjs';
import managerManifest from '../../packages/plugins/source-mediamanager/manifest.json' with { type: 'json' };
import jellyfinManifest from '../../packages/plugins/source-jellyfin/manifest.json' with { type: 'json' };
import embyManifest from '../../packages/plugins/source-emby/manifest.json' with { type: 'json' };

const userId = '1'.repeat(32), movie = '2'.repeat(32), groupId = '3'.repeat(32), a = '4'.repeat(32), b = '5'.repeat(32);
const stamp = '2026-03-29T01:02:03.1234567Z';
const info = { GroupId: groupId, GroupName: 'Sunday', State: 'Waiting', Participants: ['Alice', 'Bob'] };
for (const [manifest, connect, restore] of [[managerManifest, manager, restoreManager], [jellyfinManifest, jellyfin, restoreJellyfin]] as const) {
  async function fixture(policy: Record<string, unknown>, id = userId) {
    const calls: { path: string; method: string; body: unknown }[] = [];
    const ctx = { appVersion: '1', deviceId: 'player', locale: 'en-US', storage: createScopedStorage(createMemoryBackend(), manifest.id, 'one'),
      fetch: async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
        const url = new URL(String(input)), path = url.pathname.substring('/my-server/'.length);
        assert.equal(url.origin, 'https://movie.test');
        assert.ok(url.pathname.startsWith('/my-server/'));
        const headers = new Headers(init?.headers);
        const authorization = headers.get('Authorization');
        assert.match(authorization ?? '', /DeviceId="player"/);
        calls.push({ path, method: init?.method ?? 'GET', body: init?.body ? JSON.parse(String(init.body)) : undefined });
        if (path === 'Users/AuthenticateByName') return Response.json({ AccessToken: 'my-token', User: { Id: id, Policy: policy }, ServerId: 'server' });
        assert.match(authorization!, /Token="my-token"/);
        if (path === 'Users/' + userId + '/Items' || path === 'Shows/' + a + '/Episodes') {
          const series = path.startsWith('Shows');
          assert.equal(url.searchParams.get('UserId'), userId);
          assert.equal(url.searchParams.get('IncludeItemTypes'), series ? null : 'Movie,Series,Episode');
          assert.equal(url.searchParams.get('SearchTerm'), series ? null : 'film & more');
          assert.equal(url.searchParams.get('StartIndex'), series ? '40' : '0');
          return Response.json({ Items: [
            { Id: movie, Name: 'Film', Type: 'Movie' }, { Id: a, Name: 'Show', Type: 'Series' },
            { Id: b, SeriesId: a, Name: 'Episode', Type: 'Episode' },
            { Id: groupId, Name: 'Unavailable', IsMissing: true, Type: 'Episode' },
            { Id: groupId, Name: 'Locked', PlayAccess: 'None', Type: 'Movie' },
          ], TotalRecordCount: 45 });
        }
        if (path === 'SyncPlay/List') return Response.json([info]);
        if (path === 'SyncPlay/New' || path === 'SyncPlay/' + groupId) return Response.json(info);
        if (path === 'GetUtcTime') return Response.json({ RequestReceptionTime: stamp, ResponseTransmissionTime: stamp });
        if (path === 'Users/Me') return Response.json({ Id: id, Policy: policy });
        return new Response(null, { status: 204 });
      } };
    const session: SourceSession = await connect({ username: 'Alice', address: 'https://movie.test/my-server', password: '' }, ctx);
    return { session, calls, ctx };
  }
  test(manifest.name + ' scopes group capabilities to the signed-in user and preserves permissions across restore', async () => {
    const admin = await fixture({ IsAdministrator: true, SyncPlayAccess: 'None' });
    assert.ok(admin.session.createSyncGroup);
    for (const [policy, id] of [[{ SyncPlayAccess: 'None' }, userId], [{}, userId],
      [{ SyncPlayAccess: 'CreateAndJoinGroups', EnableMediaPlayback: false }, userId],
      [{ IsAdministrator: true }, '0'.repeat(32)]] as const) {
      const { session } = await fixture(policy, id);
      if (id === '0'.repeat(32)) {
        assert.equal(session.accountKind, 'admin-api-key');
        assert.equal(session.playable, false);
        assert.equal(session.prepare, undefined);
        assert.equal(session.browseMovies, undefined);
        assert.equal(session.realtime, undefined);
      }
      assert.equal(session.listSyncGroups, undefined);
      assert.equal(session.searchSyncItems, undefined);
      assert.equal(session.realtime?.syncMessageTypes, undefined);
    }
    const { session, ctx, calls } = await fixture({ SyncPlayAccess: 'JoinGroups' });
    assert.ok(session.canCreateSyncGroup);
    assert.ok(session.joinSyncGroup);
    const restored: SourceSession = await restore(ctx);
    assert.ok(restored.canCreateSyncGroup);
    assert.ok(restored.joinSyncGroup);
    assert.deepEqual(calls.map(call => call.path), ['Users/AuthenticateByName']);
    assert.equal(await session.canCreateSyncGroup!(), false);
    await assert.rejects(restored.createSyncGroup!('Test'), /forbidden/);
    assert.ok(!calls.some(call => call.path === 'SyncPlay/New'));
    const legacy = JSON.parse((await ctx.storage.get('session'))!);
    delete legacy.login.User.Policy.SyncPlayAccess;
    await ctx.storage.set('session', JSON.stringify(legacy));
    assert.ok((await restore(ctx)).joinSyncGroup);
    assert.equal(calls.at(-1)?.path, 'Users/Me');
  });
  test(manifest.name + ' rechecks group policy and searches playable episodes on the owning account', async () => {
    const policy = { SyncPlayAccess: 'JoinGroups' };
    const { session, calls } = await fixture(policy);
    const results = await session.searchSyncItems!(' film & more ', 0);
    assert.deepEqual(results.entries.map(entry => entry.kind), ['movie', 'series', 'episode']);
    assert.equal(results.next, 5);
    assert.deepEqual((await session.searchSyncItems!('', 40, a)).entries.map(entry => entry.id), [b]);
    await assert.rejects(session.searchSyncItems!('', 0, '../'), /response/);
    await assert.rejects(session.createSyncGroup!('  '), /request/);
    policy.SyncPlayAccess = 'CreateAndJoinGroups';
    assert.equal(await session.canCreateSyncGroup!(), true);
    assert.equal((await session.createSyncGroup!('Test')).groupId, groupId);
    policy.SyncPlayAccess = 'None';
    await assert.rejects(session.canCreateSyncGroup!(), /forbidden/);
    await assert.rejects(session.createSyncGroup!('Test'), /forbidden/);
    assert.equal(calls.filter(call => call.path === 'SyncPlay/New').length, 1);
  });
  test(manifest.name + ' maps wire time, queue occurrences, membership errors and scoped actions', async () => {
    const { session, calls } = await fixture({ SyncPlayAccess: 'CreateAndJoinGroups' });
    assert.deepEqual(await session.listSyncGroups!(), [{ groupId, name: 'Sunday', state: 'waiting', participants: ['Alice', 'Bob'] }]);
    assert.deepEqual(await session.syncClock!(), { receivedMs: Date.parse(stamp), sentMs: Date.parse(stamp) });
    const group = await session.createSyncGroup!(' Sunday ');
    await session.joinSyncGroup!(group.groupId);
    const decode = session.decodeSyncEvent!;
    const update = (Type: string, Data: unknown) => ({ MessageType: 'SyncPlayGroupUpdate', Data: { GroupId: groupId, Type, Data } });
    const playlist = { Reason: 'NewPlaylist', Playlist: [{ ItemId: movie, PlaylistItemId: a }, { ItemId: movie, PlaylistItemId: b }],
      PlayingItemIndex: 1, StartPositionTicks: 12450000, RepeatMode: 'RepeatNone', ShuffleMode: 'Sorted' };
    assert.deepEqual(decode(update('PlayQueue', playlist)), { type: 'queue', groupId, currentId: b, position: 1.245,
      entries: [{ itemId: movie, queueId: a }, { itemId: movie, queueId: b }], prepare: true, repeat: 'none', shuffled: false });
    assert.equal(decode(update('PlayQueue', { ...playlist, PlayingItemIndex: 3 })), undefined);
    assert.equal(decode(update('PlayQueue', { ...playlist, StartPositionTicks: 2 ** 54 })), undefined);
    assert.equal(decode(update('PlayQueue', { ...playlist, Playlist: [playlist.Playlist[0], playlist.Playlist[0]] })), undefined);
    const command = { MessageType: 'SyncPlayCommand', Data: { GroupId: groupId, PlaylistItemId: b, PositionTicks: 1250000,
      When: stamp, EmittedAt: stamp, Command: 'Unpause' } };
    assert.deepEqual(decode(command), { type: 'command', groupId, queueId: b, position: 0.125, operation: 'play',
      emittedAtMs: Date.parse(stamp), atMs: Date.parse(stamp) });
    assert.equal(decode({ ...command, Data: { ...command.Data, When: 'bad-date' } }), undefined);
    assert.deepEqual(decode(update('GroupDoesNotExist', '')), { type: 'error', reason: 'missing' });
    assert.deepEqual(decode(update('LibraryAccessDenied', '')), { type: 'error', reason: 'denied', groupId });
    assert.equal(decode({ MessageType: 'UserDataChanged' }), undefined);
    await session.sendSyncAction!({ type: 'setQueue', itemIds: [movie, movie], index: 1, position: 1.245 });
    await session.sendSyncAction!({ type: 'ready', queueId: b, position: 1.25, playing: false, serverTimeMs: Date.parse(stamp) });
    await session.sendSyncAction!({ type: 'move', queueId: b, index: 0 });
    await session.sendSyncAction!({ type: 'remove', queueId: a });
    await session.sendSyncAction!({ type: 'next', queueId: b });
    await session.leaveSyncGroup!();
    assert.deepEqual(calls.slice(-8).map(call => [call.path, call.method, call.body]), [
      ['SyncPlay/New', 'POST', { GroupName: 'Sunday' }], ['SyncPlay/Join', 'POST', { GroupId: groupId }],
      ['SyncPlay/SetNewQueue', 'POST', { PlayingQueue: [movie, movie], PlayingItemPosition: 1, StartPositionTicks: 12450000 }],
      ['SyncPlay/Ready', 'POST', { PlaylistItemId: b, When: '2026-03-29T01:02:03.123Z', PositionTicks: 12500000, IsPlaying: false }],
      ['SyncPlay/MovePlaylistItem', 'POST', { PlaylistItemId: b, NewIndex: 0 }],
      ['SyncPlay/RemoveFromPlaylist', 'POST', { PlaylistItemIds: [a], ClearPlaylist: false, ClearPlayingItem: false }],
      ['SyncPlay/NextItem', 'POST', { PlaylistItemId: b }], ['SyncPlay/Leave', 'POST', undefined],
    ]);
  });
}

test('undeclared capabilities, anonymous users, API keys and removed slots cannot dispatch group requests', async () => {
  assert.ok(!embyManifest.sourceCapabilities.includes('syncPlay'));
  const methods = { async listSyncGroups() { return []; }, async getSyncGroup() { throw Error(); }, async joinSyncGroup() {},
    async leaveSyncGroup() {}, async syncClock() { return { receivedMs: 0, sentMs: 0 }; }, async sendSyncAction() {}, decodeSyncEvent() { return undefined; } };
  for (const [declared, accountKind, id, eligible] of [[false, 'user', userId, false], [true, 'anonymous', userId, false],
    [true, 'admin-api-key', userId, false], [true, 'user', '0'.repeat(32), true], [true, 'user', userId, true]] as const) {
    const plugin: SourcePlugin = { manifest: { id: 'group-fixture', name: 'Fixture', version: '1', slot: 'source',
      sourceCapabilities: declared ? ['playback', 'syncPlay'] : ['playback'] }, async connect() {
        return { address: 'https://server.test', serverName: 'Test', serverId: 'test', userId: id, playable: true, accountKind, ...methods, async signOut() {},
          realtime: { url: 'wss://server.test/socket', syncMessageTypes: ['Group'], invalidationTypes: {}, messageTypeField: 'type' } };
      } };
    const hub = createLibraryHub([plugin], '1');
    const slot = await hub.connectSlot({ pluginId: plugin.manifest.id, deviceId: 'device', values: {} });
    assert.equal(slot.capabilities.includes('syncPlay'), eligible);
    assert.equal(Boolean(hub.realtimeSlots()[0]?.syncMessageTypes?.length), eligible);
    if (eligible) {
      assert.deepEqual(await hub.listSyncGroups(slot.slotId), { groups: [], canCreate: false });
      assert.throws(() => hub.createSyncGroup(slot.slotId, 'Test'), /forbidden/);
      await hub.removeSlot(slot.slotId);
    }
    await assert.rejects(hub.listSyncGroups(slot.slotId), /forbidden/);
  }
});

test('equal server playback IDs on two group-capable accounts report to their originating users', async () => {
  const reports: [string, string, string][] = [];
  const entered = Promise.withResolvers<void>(), finish = Promise.withResolvers<void>();
  let hold = false;
  const plugin: SourcePlugin = { manifest: { id: managerManifest.id, name: managerManifest.name, version: '1',
    slot: 'source', sourceCapabilities: ['playback', 'syncPlay'] }, connect: manager };
  const hub = createLibraryHub([plugin], '1', { fetchSource: () => async (input, init) => {
    const path = new URL(String(input)).pathname;
    const body = init?.body && JSON.parse(String(init.body));
    if (path === '/Users/AuthenticateByName') return Response.json({ AccessToken: body.Username, ServerId: 'same-server',
      User: { Id: body.Username === 'Alice' ? a : b, Name: body.Username, Policy: { SyncPlayAccess: 'JoinGroups' } } });
    const token = new Headers(init?.headers).get('Authorization')?.match(/Token="([^"]+)"/)?.[1];
    assert.ok(token);
    if (path === '/Items/' + movie + '/PlaybackInfo') {
      assert.equal(body.UserId, token === 'Alice' ? a : b);
      if (hold) { entered.resolve(); await finish.promise; }
      return Response.json({ PlaySessionId: groupId, MediaSources: [{ Id: movie, Container: 'mp4', SupportsDirectPlay: true,
        MediaStreams: [{ Type: 'Video', Codec: 'h264', Index: 0 }] }] });
    }
    if (path.startsWith('/Sessions/Playing')) reports.push([token, path, body.PlaySessionId]);
    return new Response(null, { status: 204 });
  } });
  const [alice, bob] = await Promise.all(['Alice', 'Bob'].map(username => hub.connectSlot({ pluginId: plugin.manifest.id, deviceId: username,
    values: { address: 'https://movie.test', username, password: '' } })));
  const prepare = (slotId: string) => hub.prepare(movie, 0, HOST_PLAYBACK_MIME_TYPES, true, { slotId });
  const [left, right] = await Promise.all([prepare(alice!.slotId), prepare(bob!.slotId)]);
  assert.notEqual(left.id, right.id);
  for (const stream of [left, right]) await hub.update(stream.id, 'start', 0, true);
  for (const stream of [right, left]) await hub.update(stream.id, 'stop', 5, true);
  assert.deepEqual(reports, [
    ['Alice', '/Sessions/Playing', groupId], ['Bob', '/Sessions/Playing', groupId],
    ['Bob', '/Sessions/Playing/Stopped', groupId], ['Alice', '/Sessions/Playing/Stopped', groupId],
  ]);
  hold = true;
  const late = prepare(alice!.slotId);
  await entered.promise;
  await hub.release(); finish.resolve();
  await assert.rejects(late, /request/);
  assert.deepEqual(reports.at(-1), ['Alice', '/Sessions/Playing/Stopped', groupId]);
  await hub.signOut();
});
