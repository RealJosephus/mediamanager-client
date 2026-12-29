import assert from 'node:assert/strict';
import test from 'node:test';
import { createLibraryHub } from '../../packages/app-state/src/library.ts';
import type { SourcePlugin, SourceSession } from '../../packages/plugin-sdk/src/index.ts';
import { ClientMediaStore } from '../../packages/sqlite-engine/src/index.ts';
import { libraryDatabase } from '../sqlite/library-database.ts';

async function fixture(t: test.TestContext, extra: SourcePlugin[] = []) {
  const store = new ClientMediaStore(await libraryDatabase(t));
  const events: string[] = [];
  let username = 'Viewer', manager = false, protectedProfile = false, generation = 0;
  let mayPlay = true;
  let visibility = 'original';
  let probe: ((signal: AbortSignal) => Promise<void>) | undefined;
  let restore: (() => Promise<void>) | undefined;
  function session(): SourceSession {
    const elevated = manager, key = ++generation, playbackAllowed = mayPlay, catalogScope = visibility;
    return {
      address: 'https://account.test/base', serverId: 'home', userId: 'user', username,
      serverName: 'Server', accountKind: 'user', playable: true, playbackAllowed,
      catalogScope,
      async browseMovies() {
        return { entries: [{ id: 'film', title: 'Private feature', overview: '', position: 0, duration: 123,
          providerIds: { tmdb: '42' } }], next: null };
      },
      realtime: { url: 'wss://account.test/socket', messageTypeField: 'type', invalidationTypes: {},
        adminFeeds: { sessions: { start: 'start', stop: 'stop', event: 'update' } } },
      async reviewAccess(signal) {
        events.push('check:' + key);
        await probe?.(signal);
        const catalogChanged = catalogScope !== visibility;
        return { reload: catalogChanged || elevated !== manager || playbackAllowed !== mayPlay, catalogChanged, username };
      },
      ...elevated && { async loadAdminState() { throw Error('unused'); } },
      async profileLockEnabled() { return protectedProfile; },
      async setProfileLock(value) { protectedProfile = value; },
      async verifyProfilePin(pin) { return pin === '1234' ? 'accepted' : 'rejected'; },
      async prepare() { return { id: 'movie', url: 'https://account.test/video', audioIndices: [], subtitleIndices: [],
        hasAudio: false, audioTracks: [], qualities: [], selectedQualityId: 'original',
        externalSubtitles: [], isHls: false, playMethod: 'DirectPlay' }; },
      async update(_, event) { events.push(event + ':' + key); },
      async dispose() { events.push('dispose:' + key); },
      async signOut() { events.push('logout:' + key); },
    };
  }
  const plugin: SourcePlugin = {
    manifest: { id: 'cinema', name: 'Movies', version: '1.0.0', slot: 'source',
      sourceCapabilities: ['playback', 'declarativeAdmin', 'profileLock'] },
    async connect() { return session(); },
    async restore() { const fresh = session(); await restore?.(); return fresh; },
  };
  const hub = createLibraryHub([plugin, ...extra], '1', { mediaStore: store });
  t.after(() => hub.close());
  const { slotId } = await hub.connectSlot({ pluginId: plugin.manifest.id, deviceId: 'test', values: {} });
  return { hub, slotId, store, events, check: () => hub.refreshAccess(slotId),
    rename(name: string) { username = name; },
    elevate(value: boolean) { manager = value; },
    playback(value: boolean) { mayPlay = value; },
    visibility(value: string) { visibility = value; },
    onCheck(callback?: typeof probe) { probe = callback; },
    onRestore(callback?: typeof restore) { restore = callback; } };
}

test('a narrower catalog withdraws rendered media and partitions cached identities before a slow restore completes', async t => {
  const f = await fixture(t);
  const { hub, slotId, store } = f;
  const withdrawn: string[] = [];
  const off = hub.subscribeCatalogRevoked(id => withdrawn.push(id));
  const find = (scope?: string) => store.findCatalog('movie', { tmdb: '42' }, Date.now(), scope ? { [slotId]: scope } : undefined);
  await hub.browseMerged('movie');
  assert.equal((await find('original'))[0]?.itemId, 'film');
  assert.deepEqual(await find(), []);
  const media = await hub.prepare('film', 0, [], true, { slotId });
  const entered = Promise.withResolvers<void>(), finish = Promise.withResolvers<void>();
  f.onRestore(async () => { entered.resolve(); await finish.promise; });
  f.visibility('limited');
  const review = f.check();
  try {
    await entered.promise;
    assert.deepEqual(withdrawn, [slotId]);
    assert.equal(media.accessSignal?.aborted, true);
    assert.deepEqual(await find('limited'), []);
  } finally { finish.resolve(); }
  assert.equal(await review, true);
  assert.equal(await f.check(), false);
  assert.deepEqual(withdrawn, [slotId]);
  await hub.browseMerged('movie');
  assert.deepEqual(await find('original'), []);
  assert.equal((await find('limited'))[0]?.title, 'Private feature');
  off();
  f.visibility('other');
  assert.equal(await f.check(), true);
  assert.deepEqual(withdrawn, [slotId]);
});

test('renaming the signed-in user retains playback, while new grants replace the old session without signing out', async t => {
  const f = await fixture(t);
  const { slotId, hub, events, check } = f;
  await hub.setServerAlias(slotId, 'My alias');
  const media = await hub.prepare('film', 0, [], true, { slotId });
  assert.ok(media.accessSignal);
  assert.equal(await check(), false);
  f.rename('Current name');
  assert.equal(await check(), true);
  assert.deepEqual(events, ['check:1', 'check:1']);
  assert.equal(media.accessSignal.aborted, false);
  assert.equal((await f.store.listConnectionSlots())[0]?.username, 'Current name');
  assert.equal(hub.realtimeSlots()[0]?.adminFeeds, undefined);
  f.elevate(true);
  assert.equal(await check(), true);
  assert.deepEqual(events.slice(-3), ['check:1', 'stop:1', 'dispose:1']);
  assert.equal(media.accessSignal.aborted, true);
  assert.ok(hub.realtimeSlots()[0]?.adminFeeds);
  assert.ok((await f.store.listConnectionSlots())[0]?.capabilities.includes('declarativeAdmin'));
  f.elevate(false);
  assert.equal(await check(), true);
  assert.equal(hub.realtimeSlots()[0]?.adminFeeds, undefined);
  const overview = await hub.connectionOverview();
  assert.equal(overview.slots[0]?.serverName, 'My alias');
  assert.equal(overview.slots[0]?.username, 'Current name');
  assert.equal(overview.slots[0]?.capabilities.includes('declarativeAdmin'), false);
  assert.equal(events.some(step => step.startsWith('logout:')), false);
});

test('opening a scoped result rechecks current video priority without widening the original search', async t => {
  const reads: string[] = [];
  function server(id: string): SourcePlugin {
    return {
      manifest: { id, name: id, version: '1.0.0', slot: 'source', sourceCapabilities: ['catalog', 'playback'] },
      async connect() {
        return { serverId: id, serverName: id, playable: true,
          async browseMovies() {
            reads.push(id);
            return { entries: [{ id, title: 'The lagoon', overview: '', position: 0, duration: 123,
              providerIds: { tmdb: '42' } }], next: null };
          },
          async signOut() {} };
      },
    };
  }
  const f = await fixture(t, [server('second'), server('outside')]);
  const connect = (pluginId: string) => f.hub.connectSlot({ pluginId, deviceId: 'test', values: {} });
  const second = await connect('second');
  const original = (await f.hub.browseMerged('movie')).entries[0]!;
  assert.deepEqual(original.playableSources.map(row => row.itemId), ['film', 'second']);
  const card = { ...original, mediaCard: { id: 'film', kind: 'movie' as const, title: 'Private feature',
    playable: true, overview: '', position: 30, duration: 123, versionId: 'first-cut' } };
  const outside = await connect('outside');
  await f.hub.moveSlot(second.slotId, -1);
  await f.hub.moveSlot(outside.slotId, -1);
  await f.hub.moveSlot(outside.slotId, -1);
  const promoted = await f.hub.resolveMergedEntry(card);
  assert.deepEqual(promoted.playableSources.map(row => row.slotId), [second.slotId, f.slotId]);
  assert.equal(promoted.targetItemId, 'second');
  assert.equal(promoted.mediaCard, undefined);
  await f.hub.moveSlot(f.slotId, -1);
  assert.equal((await f.hub.resolveMergedEntry(card)).mediaCard?.versionId, 'first-cut');
  f.playback(false);
  assert.equal(await f.check(), true);
  const changed = await f.hub.resolveMergedEntry(card);
  assert.equal(changed.targetItemId, 'second');
  assert.deepEqual(changed.playableSources.map(row => row.itemId), ['second']);
  const only = { ...card, allSources: card.allSources.filter(row => row.slotId === f.slotId) };
  const readOnly = await f.hub.resolveMergedEntry(only);
  assert.equal(readOnly.targetItemId, 'film');
  assert.ok(!readOnly.playable && !readOnly.metadataOnlyFallback && readOnly.allSources[0]?.restricted);
  assert.deepEqual(readOnly.playableSources, []);
  f.visibility('limited');
  assert.equal(await f.check(), true);
  await assert.rejects(f.hub.resolveMergedEntry(card), /unavailable/);
  assert.deepEqual(reads, ['second']);
});

test('a discovery detail reselects an authorized edition and rejects a superseded catalog', async t => {
  for (const alternate of [false, true]) {
    let detailReads = 0;
    const plugin = (playable: boolean): SourcePlugin => {
      const id = playable ? 'alternate' : 'discovery';
      const work = { id, title: 'The lagoon', overview: 'Coast', position: 0, duration: 0, providerIds: { tmdb: '42' } };
      return {
        manifest: { id, name: id, version: '1.0.0', slot: 'source',
          sourceCapabilities: playable ? ['catalog', 'playback'] : ['catalog', 'metadata'] },
        async connect() {
          return { serverId: id, serverName: id, playable,
            async browseMovies() { return { entries: [work], next: null }; },
            async catalogDetails() { detailReads++; return work; },
            async signOut() {} };
        },
      };
    };
    const sources = alternate ? [plugin(false), plugin(true)] : [plugin(false)];
    const f = await fixture(t, sources);
    for (const source of sources) await f.hub.connectSlot({ pluginId: source.manifest.id, deviceId: 'test', values: {} });
    const card = (await f.hub.browseMerged('movie')).entries[0]!;
    assert.equal(card.targetItemId, 'film');
    f.playback(false);
    assert.equal(await f.check(), true);
    const limited = await f.hub.resolveMergedEntry(card);
    assert.equal(limited.targetItemId, alternate ? 'alternate' : 'discovery');
    assert.equal(limited.metadataOnlyFallback, !alternate);
    assert.equal(limited.playable, alternate);
    assert.deepEqual(limited.playableSources.map(row => row.itemId), alternate ? ['alternate'] : []);
    assert.equal(limited.allSources.find(row => row.slotId === f.slotId)?.restricted, true);
    assert.equal(limited.discoveryDetail?.overview, alternate ? undefined : 'Coast');
    f.playback(true);
    assert.equal(await f.check(), true);
    const restored = await f.hub.resolveMergedEntry(limited);
    assert.equal(restored.targetItemId, 'film');
    assert.equal(restored.playableSources[0]?.slotId, f.slotId);
    assert.equal(restored.allSources.filter(row => row.slotId === f.slotId).length, 1);
    assert.equal(detailReads, alternate ? 0 : 1);
    f.visibility('limited');
    assert.equal(await f.check(), true);
    await assert.rejects(f.hub.resolveMergedEntry(card), /unavailable/);
    await assert.rejects(f.hub.resolveMergedEntry(restored), /unavailable/);
    const fresh = (await f.hub.browseMerged('movie')).entries[0]!;
    assert.equal((await f.hub.resolveMergedEntry(fresh)).targetItemId, 'film');
  }
});

test('playback grants can change independently of the media profile and administration', async t => {
  const f = await fixture(t);
  f.elevate(true);
  f.playback(false);
  assert.equal(await f.check(), true);
  const [slot] = (await f.hub.connectionOverview()).slots;
  assert.equal(slot?.playable, true);
  assert.equal(slot?.playbackAllowed, false);
  assert.equal((await f.store.listConnectionSlots())[0]?.playbackAllowed, undefined);
  assert.equal(slot?.capabilities.includes('playback'), false);
  assert.ok(slot?.capabilities.includes('declarativeAdmin'));
  assert.ok(slot.capabilities.includes('profileLock'));
  await assert.rejects(f.hub.prepare('film', 0, [], true, { slotId: f.slotId }), /forbidden/);
  f.playback(true);
  assert.equal(await f.check(), true);
  assert.equal((await f.hub.connectionOverview()).slots[0]?.playbackAllowed, undefined);
  assert.ok((await f.store.listConnectionSlots())[0]?.capabilities.includes('playback'));
  const stream = await f.hub.prepare('film', 0, [], true, { slotId: f.slotId });
  assert.equal(stream.accessSignal?.aborted, false);
  assert.ok(!f.events.some(step => step.startsWith('logout:')));
});

test('discovery lookups skip restricted servers while merged browsing still shows their catalog', async t => {
  const calls: string[] = [];
  const plugin: SourcePlugin = {
    manifest: { id: 'cinema', name: 'Movies', version: '1.0.0', slot: 'source', sourceCapabilities: ['catalog', 'playback'] },
    async connect({ label }) {
      const name = String(label), playable = name !== 'discovery';
      return { serverId: name, serverName: name, playable, userId: playable ? 'user' : undefined,
        accountKind: playable ? 'user' : 'anonymous', playbackAllowed: name === 'open',
        async signOut() {},
        async browseMovies() {
          calls.push(name);
          return { entries: [{ id: name + '-id', title: name, overview: '', position: 0, duration: 123,
            providerIds: { tmdb: '42' } }], next: null };
        } };
    },
  };
  const hub = createLibraryHub([plugin], '1');
  t.after(() => hub.close());
  const connect = (label: string) => hub.connectSlot({ pluginId: 'cinema', deviceId: 'device', values: { label } });
  const restricted = await connect('restricted');
  const one = (await hub.browseMerged('movie')).entries[0]!;
  assert.equal(one.targetSlotId, restricted.slotId);
  assert.equal(one.playable, false);
  assert.equal(one.metadataOnlyFallback, false);
  const discovery = await connect('discovery');
  const fallback = (await hub.browseMerged('movie')).entries[0]!;
  assert.equal(fallback.targetSlotId, discovery.slotId);
  assert.equal(fallback.metadataOnlyFallback, true);
  calls.length = 0;
  assert.deepEqual((await hub.resolveMergedEntry(fallback)).playableSources, []);
  assert.deepEqual(calls, []);
  const open = await connect('open');
  const match = await hub.resolveMergedEntry(fallback);
  assert.deepEqual(calls, ['open']);
  assert.equal(match.targetSlotId, open.slotId);
  assert.equal(match.targetItemId, 'open-id');
  assert.deepEqual(match.playableSources.map(row => row.slotId), [open.slotId]);
  const merged = (await hub.browseMerged('movie')).entries[0]!;
  assert.equal(merged.title, 'restricted');
  assert.equal(merged.targetSlotId, open.slotId);
  assert.deepEqual(merged.playableSources.map(row => row.slotId), [open.slotId]);
  calls.length = 0;
  const found = await hub.resolvePlayableSources({ domain: 'movie', title: 'restricted', providerIds: { tmdb: '42' } });
  assert.deepEqual(found.map(row => row.slotId), [open.slotId]);
  assert.deepEqual(calls, ['open']);
});

test('access is withdrawn before a slow restore can deliver a new session', async t => {
  const f = await fixture(t);
  const stream = await f.hub.prepare('film', 0, [], true, { slotId: f.slotId });
  const entered = Promise.withResolvers<void>(), finish = Promise.withResolvers<void>();
  f.onRestore(async () => { entered.resolve(); await finish.promise; });
  f.elevate(true);
  const pending = f.check();
  await entered.promise;
  try {
    assert.equal(stream.accessSignal?.aborted, true);
    await assert.rejects(f.hub.prepare('film', 0, [], true, { slotId: f.slotId }), /forbidden/);
    await assert.rejects(f.hub.loadAdminView(f.slotId), /forbidden/);
  } finally { finish.resolve(); }
  assert.equal(await pending, true);
  const next = await f.hub.prepare('film', 0, [], true, { slotId: f.slotId });
  assert.equal(next.accessSignal?.aborted, false);
  await f.hub.release();
  assert.equal(next.accessSignal?.aborted, true);
  assert.deepEqual(f.events.filter(value => value.startsWith('stop:')), ['stop:1', 'stop:2']);
});

test('a late review cannot republish grants across a profile lock, even after unlocking the same slot', async t => {
  const f = await fixture(t);
  const { hub, slotId } = f;
  assert.equal(await hub.setProfileLock(slotId, '1234'), 'accepted');
  const stream = await hub.prepare('film', 0, [], true, { slotId });
  const entered = Promise.withResolvers<AbortSignal>(), finish = Promise.withResolvers<void>();
  f.onCheck(async signal => { entered.resolve(signal); await finish.promise; });
  f.elevate(true);
  const pending = f.check();
  const signal = await entered.promise;
  await hub.lockProfiles();
  assert.equal(stream.accessSignal?.aborted, true);
  assert.equal(signal.aborted, true);
  assert.equal(await f.check(), false);
  f.elevate(false);
  assert.equal(await hub.unlockProfile(slotId, '1234'), 'accepted');
  finish.resolve();
  assert.equal(await pending, false);
  assert.equal(hub.realtimeSlots()[0]?.adminFeeds, undefined);
  f.onCheck();
  f.elevate(true);
  assert.equal(await f.check(), true);
  await hub.lockProfiles();
  assert.deepEqual((await hub.connectionOverview()).locked, [slotId]);
});

test('a PIN unlock can only publish current grants after verifying the restored account', async t => {
  const f = await fixture(t);
  const { hub, slotId } = f;
  assert.equal(await hub.setProfileLock(slotId, '1234'), 'accepted');
  await hub.lockProfiles();
  f.elevate(true);
  f.rename('Current account');
  assert.equal(await hub.unlockProfile(slotId, 'bad'), 'rejected');
  assert.deepEqual(hub.realtimeSlots(), []);
  assert.equal((await f.store.listConnectionSlots())[0]?.username, 'Viewer');
  assert.equal(await hub.unlockProfile(slotId, '1234'), 'accepted');
  assert.ok(hub.realtimeSlots()[0]?.adminFeeds);
  assert.equal((await f.store.listConnectionSlots())[0]?.username, 'Current account');
  await hub.lockProfiles();
  f.elevate(false);
  const entered = Promise.withResolvers<void>(), finish = Promise.withResolvers<void>();
  f.onRestore(async () => { entered.resolve(); await finish.promise; });
  const unlock = hub.unlockProfile(slotId, '1234');
  await entered.promise;
  await hub.lockProfiles();
  finish.resolve();
  await assert.rejects(unlock, /unavailable/);
  assert.deepEqual(hub.realtimeSlots(), []);
  f.onRestore();
  assert.equal(await hub.unlockProfile(slotId, '1234'), 'accepted');
  assert.equal(hub.realtimeSlots()[0]?.adminFeeds, undefined);
  assert.ok(!(await f.store.listConnectionSlots())[0]?.capabilities.includes('declarativeAdmin'));
  assert.equal(f.events.some(step => step.startsWith('logout:')), false);
});

test('logout wins against a delayed grant restore without recreating the SQLite account', async t => {
  const f = await fixture(t);
  const entered = Promise.withResolvers<void>(), finish = Promise.withResolvers<void>();
  f.onRestore(async () => { entered.resolve(); await finish.promise; });
  f.elevate(true);
  const pending = f.check();
  await entered.promise;
  await f.hub.removeSlot(f.slotId);
  finish.resolve();
  assert.equal(await pending, false);
  assert.deepEqual(await f.store.listConnectionSlots(), []);
  assert.deepEqual(f.hub.realtimeSlots(), []);
  assert.deepEqual(f.events, ['check:1', 'logout:1', 'dispose:1', 'dispose:2']);
});

test('overlapping notices coalesce and an expired account stays available only for reauthentication', async t => {
  const f = await fixture(t);
  const entered = Promise.withResolvers<void>(), finish = Promise.withResolvers<void>();
  f.onCheck(async () => { entered.resolve(); await finish.promise; });
  const first = f.check();
  await entered.promise;
  const more = [f.check(), f.check(), f.check()];
  finish.resolve();
  assert.deepEqual(await Promise.all([first, ...more]), [false, false, false, false]);
  assert.deepEqual(f.events, ['check:1', 'check:1']);
  f.onCheck(async () => { throw Error('request'); });
  const media = await f.hub.prepare('film', 0, [], true, { slotId: f.slotId });
  assert.equal(await f.check(), false);
  assert.equal(media.accessSignal?.aborted, false);
  assert.equal(f.hub.realtimeSlots().length, 1);
  f.onCheck(async () => { throw Error('unauthorized'); });
  assert.equal(await f.check(), true);
  assert.equal(media.accessSignal?.aborted, true);
  assert.deepEqual(f.hub.realtimeSlots(), []);
  assert.deepEqual((await f.hub.connectionOverview()).unavailable, [f.slotId]);
  assert.deepEqual((await f.hub.connectionOverview()).accessFailures, { [f.slotId]: 'unauthorized' });
  assert.equal(f.events.at(-1), 'dispose:1');
  for (const reason of ['forbidden', 'identity-mismatch', 'unauthorized', 'request', 'private response text']) {
    f.onRestore(async () => { throw Error(reason); });
    await f.hub.restorePersistedState();
    const overview = await f.hub.connectionOverview();
    assert.deepEqual(overview.unavailable, [f.slotId]);
    assert.deepEqual(overview.accessFailures, ['request', 'private response text'].includes(reason)
      ? undefined : { [f.slotId]: reason });
  }
  f.onRestore();
  await f.hub.restorePersistedState();
  const restored = await f.hub.connectionOverview();
  assert.deepEqual(restored.unavailable, []);
  assert.equal(restored.accessFailures, undefined);
});

test('a failed restore after confirmed revocation cannot retain the previous dashboard', async t => {
  const f = await fixture(t);
  f.elevate(true);
  assert.equal(await f.check(), true);
  assert.ok(f.hub.realtimeSlots()[0]?.adminFeeds);
  f.elevate(false);
  f.onRestore(async () => { throw Error('request'); });
  assert.equal(await f.check(), true);
  assert.deepEqual(f.hub.realtimeSlots(), []);
  assert.deepEqual((await f.hub.connectionOverview()).unavailable, [f.slotId]);
  assert.equal((await f.hub.connectionOverview()).accessFailures, undefined);
  assert.equal(f.events.at(-1), 'dispose:2');
});
