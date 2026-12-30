import assert from 'node:assert/strict';
import { rangeHeaders } from '../libmedia/alternate-headers.ts';
import { readdir, readFile } from 'node:fs/promises';
import { createServer, type IncomingMessage } from 'node:http';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createLibraryHub } from '../../packages/app-state/src/library.ts';
import { WatchSyncEngine } from '../../packages/app-state/src/index.ts';
import { playbackPluginPolicy } from '../../packages/app-state/src/playback-plugins.ts';
import { videoSelection } from '../../packages/app-state/src/video.ts';
import { HOST_PLAYBACK_MIME_TYPES } from '../../apps/web/src/playback-probe.ts';
import { accessibleMediaSlots, buildDiscoveredSourcePlugins, type RawDiscoveredPlugin } from '../../packages/host-core/src/index.ts';
import { createMemoryBackend, type CrossSourceWatchEvent, type QualityOption, type SourcePreparedStream, type SourcePlugin, type SourceSession } from '../../packages/plugin-sdk/src/index.ts';
import { ClientMediaStore } from '../../packages/sqlite-engine/src/index.ts';
import { libraryDatabase } from '../sqlite/library-database.ts';

async function readJson(req: IncomingMessage) {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  return chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown> : undefined;
}

async function listen(t: test.TestContext, server: ReturnType<typeof createServer>) {
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); return new Promise<void>(resolve => server.close(() => resolve())); });
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  return `http://127.0.0.1:${address.port}`;
}

async function discoverPluginsFromDisk(): Promise<SourcePlugin[]> {
  const root = fileURLToPath(new URL('../../packages/plugins', import.meta.url));
  const dirs = await readdir(root, { withFileTypes: true });
  const raw: RawDiscoveredPlugin[] = [];
  for (const dir of dirs) {
    if (!dir.isDirectory()) continue;
    const manifestPath = join(root, dir.name, 'manifest.json');
    let manifest: Record<string, unknown>;
    try { manifest = JSON.parse(await readFile(manifestPath, 'utf8')); }
    catch { continue; }
    const entry = typeof manifest.entry === 'string' ? manifest.entry : '';
    if (!entry) continue;
    const entryUrl = pathToFileURL(join(root, dir.name, entry)).href;
    raw.push({
      manifest,
      loadModule: () => import(entryUrl),
    });
  }
  return buildDiscoveredSourcePlugins(raw);
}

test('pre-encoded options with equal bitrates preserve source identity, edition and millisecond position', async () => {
  const qualities: QualityOption[] = ['hdr-av1', 'sdr-avc'].map(id => ({
    id, label: id, original: false, bitrate: 5000000, deliveryKind: 'preencoded',
  }));
  const events: string[] = [];
  const plugin: SourcePlugin = {
    manifest: { id: 'alternate-source', name: 'Alternate', version: '1.0.0', slot: 'source', sourceCapabilities: ['playback'] },
    async connect() {
      return {
        serverId: 'service', serverName: 'Catalog', userId: 'user', playable: true, async signOut() {},
        async prepare() { throw Error('Must use the source selection callback'); },
        async selectQuality(id, positionMs, { itemId, supported, useDecoder, options }) {
          assert.equal(itemId, 'film');
          assert.equal(Math.round(positionMs * 10_000), 127_893_000, 'preserve the final reported sub-millisecond position');
          assert.deepEqual(supported, ['video/mp4']);
          assert.ok(useDecoder);
          assert.deepEqual(options, { mediaSourceId: 'edition', audioStreamIndex: 2 });
          events.push(id);
          return { id: 'provider-session', mediaSourceId: 'edition', url: 'https://media.example/sdr.mp4',
            audioIndices: [2], subtitleIndices: [], hasAudio: true, audioTracks: [], externalSubtitles: [],
            playMethod: 'DirectPlay', isHls: false, qualities, selectedQualityId: id };
        },
        async update(id, event) { events.push(id + '/' + event); },
      };
    },
  };
  const hub = createLibraryHub([plugin], '1');
  const account = await hub.connectSlot({ pluginId: plugin.manifest.id, values: { address: 'https://media.example' }, deviceId: 'test' });
  const result = await hub.prepare('film', 12.7893, ['video/mp4'], true, { slotId: account.slotId,
    mediaSourceId: 'edition', audioStreamIndex: 2, preferredTier: 'low', qualityId: qualities[1]!.id });
  assert.equal(result.selectedQualityId, 'sdr-avc');
  await hub.update(result.id, 'stop', 13, true);
  assert.deepEqual(events, ['sdr-avc', 'provider-session/stop']);
  await hub.close();
});

test('playback plugin choices stay isolated by category and an explicit disable wins over first activation', async t => {
  const mediaStore = new ClientMediaStore(await libraryDatabase(t));
  const entries = await Promise.all(['standard-playback-filters', 'shader-pack', 'danmaku-dandanplay', 'mask-mediapipe-selfie',
    'zipdepth', 'source-emby', 'web-browser'].map(async name => ({
    manifest: JSON.parse(await readFile(new URL('../../packages/plugins/' + name + '/manifest.json', import.meta.url), 'utf8')),
  })));
  const first = playbackPluginPolicy(entries, async () => mediaStore);
  const fresh = await first.list();
  assert.equal(fresh.length, 5);
  assert.ok(fresh.every(item => !item.enabled && item.onDemand));
  await assert.rejects(first.set('source-emby', true), /unsupported/);
  await assert.rejects(first.set('source-emby', 'on-demand'), /unsupported/);
  await assert.rejects(first.set('web-browser', true), /unsupported/);
  for (const { id, slot } of fresh) {
    assert.deepEqual((await first.choices(slot, fresh)).map(item => item.id), [id]);
    await assert.rejects(first.activate(slot === 'danmaku' ? 'video-mask' : 'danmaku', id), /unsupported/);
    await first.activate(slot, id);
    assert.equal((await mediaStore.listPluginEnabledStates()).get(id), true);
    await first.set(id, false);
    const restored = playbackPluginPolicy(entries, async () => mediaStore);
    assert.deepEqual(await restored.choices(slot, fresh), []);
    await assert.rejects(restored.activate(slot, id), /forbidden/);
    const reset = (await restored.set(id, 'on-demand')).find(plugin => plugin.id === id);
    assert.ok(reset?.onDemand && !reset.enabled);
    assert.equal((await mediaStore.listPluginEnabledStates()).has(id), false);
    assert.deepEqual((await first.choices(slot, fresh)).map(plugin => plugin.id), [id]);
    await first.activate(slot, id);
    assert.equal((await mediaStore.listPluginEnabledStates()).get(id), true);
    await restored.set(id, true);
    await restored.activate(slot, id);
  }
  let firstRead = true;
  const stale = playbackPluginPolicy(entries, async () => ({
    resetPluginPreference: id => mediaStore.resetPluginPreference(id),
    async listPluginEnabledStates() {
      if (!firstRead) return mediaStore.listPluginEnabledStates();
      firstRead = false;
      return new Map<string, boolean>();
    },
    async setPluginEnabled(id, enabled, onlyIfUnset) {
      await first.set(id, false);
      await mediaStore.setPluginEnabled(id, enabled, onlyIfUnset);
    },
  }));
  await assert.rejects(stale.activate('playback-filter', 'standard-playback-filters'), /forbidden/);
  assert.equal((await mediaStore.listPluginEnabledStates()).get('standard-playback-filters'), false);
});

test('a first discovery visit cannot override another window disabling the source', async t => {
  const db = await libraryDatabase(t);
  const mediaStore = new ClientMediaStore(db), other = new ClientMediaStore(db);
  const id = 'discovery';
  let opened = 0;
  const plugin: SourcePlugin = {
    manifest: { id, name: 'Search', slot: 'source', version: '1', defaultEnabled: false, sourceCapabilities: ['catalog', 'metadata'] },
    async connect(_, context) {
      opened++;
      await context.storage.set('settings', 'before-registration');
      assert.equal(await context.storage.get('settings'), 'before-registration');
      assert.deepEqual(await context.storage.listKeys(), ['settings']);
      await context.storage.delete('settings');
      assert.equal(await context.storage.get('settings'), null);
      return { serverId: 'movies', serverName: 'Movies', accountKind: 'anonymous', playable: false, async signOut() {} };
    },
  };
  const hub = createLibraryHub([plugin], '1', { mediaStore });
  assert.equal((await hub.listPlugins())[0]!.onDemand, true);
  const first = t.mock.method(mediaStore, 'setPluginEnabled', async (pluginId: string, enabled: boolean, onlyIfUnset?: boolean) => {
    assert.deepEqual([pluginId, enabled, onlyIfUnset], [id, true, true]);
    await other.setPluginEnabled(id, false);
    await other.setPluginEnabled(pluginId, enabled, onlyIfUnset);
  });
  await assert.rejects(hub.openDiscoveryCatalog(id), /forbidden/);
  assert.equal(first.mock.callCount(), 1);
  first.mock.restore();
  assert.equal(opened, 0);
  assert.equal((await mediaStore.listPluginEnabledStates()).get(id), false);
  assert.equal((await hub.listPlugins())[0]!.onDemand, false);
  assert.deepEqual(await mediaStore.listConnectionSlots(), []);
  await other.resetPluginPreference(id);
  await hub.restorePersistedState();
  const slot = await hub.openDiscoveryCatalog(id);
  assert.equal((await hub.openDiscoveryCatalog(id)).slotId, slot.slotId);
  assert.equal(opened, 1);
  assert.equal((await other.listPluginEnabledStates()).get(id), true);
  await other.setPluginEnabled(id, false);
  await assert.rejects(hub.openDiscoveryCatalog(id), /forbidden/);
  await assert.rejects(hub.connectSlot({ pluginId: id, deviceId: 'stale', values: {} }), /forbidden/);
  assert.equal(opened, 1);
  await hub.close();
});

test('login and pairing admissions cannot survive disable, release or sign-out while reading a preference', async t => {
  const mediaStore = new ClientMediaStore(await libraryDatabase(t));
  const pluginId = 'approval', input = { pluginId, deviceId: 'screen', values: {} };
  const plugin: SourcePlugin = {
    manifest: { id: pluginId, name: 'Approval', slot: 'source', version: '1', sourceCapabilities: ['playback', 'deviceSignIn'] },
    async connect() { assert.fail('Unexpected stale login'); },
    async beginDeviceSignIn() { assert.fail('Unexpected stale challenge'); },
  };
  const hub = createLibraryHub([plugin], '1', { mediaStore });
  for (const action of ['disable', 'signOut', 'release'] as const) {
    for (const login of ['connectSlot', 'beginDeviceSignIn'] as const) {
      const started = Promise.withResolvers<void>(), finish = Promise.withResolvers<void>();
      const list = mediaStore.listPluginEnabledStates.bind(mediaStore);
      const read = t.mock.method(mediaStore, 'listPluginEnabledStates', async () => {
        const snapshot = await list();
        started.resolve();
        await finish.promise;
        return snapshot;
      });
      const pending = hub[login](input);
      await Promise.race([started.promise, pending.then(() => assert.fail('Authentication ended before preference lookup'))]);
      read.mock.restore();
      if (action === 'disable') {
        await hub.setPluginEnabled(pluginId, false);
        await hub.setPluginEnabled(pluginId, true);
      } else await hub[action]();
      finish.resolve();
      await assert.rejects(pending, action === 'disable' ? /forbidden/ : /closed/);
    }
  }
  assert.deepEqual(await mediaStore.listConnectionSlots(), []);
  await hub.close();
});

test('a stale preference snapshot cannot resurrect a disabled source or retire a fresh login', async t => {
  const mediaStore = new ClientMediaStore(await libraryDatabase(t));
  const pluginId = 'preferences';
  const plugin: SourcePlugin = {
    manifest: { id: pluginId, name: 'Test', slot: 'source', version: '1', sourceCapabilities: ['catalog', 'playback'] },
    async connect() { return { serverId: 'movies', serverName: 'Movies', playable: true, async signOut() {} }; },
  };
  const hub = createLibraryHub([plugin], '1', { mediaStore });
  const input = { pluginId, deviceId: 'screen', values: {} };
  for (const enabled of [false, true]) {
    const started = Promise.withResolvers<void>(), finish = Promise.withResolvers<void>();
    const list = mediaStore.listPluginEnabledStates.bind(mediaStore);
    const read = t.mock.method(mediaStore, 'listPluginEnabledStates', async () => {
      const snapshot = await list();
      started.resolve();
      await finish.promise;
      return snapshot;
    });
    const refreshing = hub.restorePersistedState();
    await Promise.race([started.promise, refreshing.then(() => assert.fail('Expected a pending preference read'))]);
    read.mock.restore();
    await hub.setPluginEnabled(pluginId, enabled);
    const fresh = enabled ? await hub.connectSlot(input) : undefined;
    finish.resolve();
    await refreshing;
    assert.equal((await hub.listPlugins())[0]!.enabled, enabled);
    assert.deepEqual((await hub.listSlots()).slots, fresh ? [fresh] : []);
  }
  await hub.close();
});

test('a pairing poll releases once and clears private keys on an external disable or a failed disposer', async t => {
  const db = await libraryDatabase(t), mediaStore = new ClientMediaStore(db), other = new ClientMediaStore(db);
  const pluginId = 'pair-cleanup', input = { pluginId, deviceId: 'screen', values: {} };
  for (const mode of ['refresh', 'poll', 'throw'] as const) {
    const entered = Promise.withResolvers<void>();
    let disposed = 0, polls = 0;
    await other.resetPluginPreference(pluginId);
    const plugin: SourcePlugin = {
      manifest: { id: pluginId, slot: 'source', name: 'Pair', version: '1', sourceCapabilities: ['deviceSignIn'] },
      async connect() { assert.fail('Unexpected login'); },
      async beginDeviceSignIn(_, context) {
        await context.storage.set('pin', 'temporary');
        return {
          code: '123456', expiresAtMs: Date.now() + 60_000, pollIntervalMs: 2000,
          async poll(signal) {
            polls++;
            entered.resolve();
            await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }));
            throw Error('cancelled');
          },
          dispose() { disposed++; if (mode === 'throw') throw Error('dispose failed'); },
        };
      },
    };
    const hub = createLibraryHub([plugin], '1', { mediaStore });
    const { id } = await hub.beginDeviceSignIn(input);
    const scope = other.scopedPluginStorage(pluginId, id);
    assert.equal(await scope.get('pin'), 'temporary');
    if (mode === 'poll') {
      await other.setPluginEnabled(pluginId, false);
      await assert.rejects(hub.pollDeviceSignIn(id), /forbidden/);
      assert.equal(polls, 0);
    } else {
      const pending = assert.rejects(hub.pollDeviceSignIn(id), /cancelled/);
      await Promise.race([entered.promise, pending.then(() => assert.fail('Expected a pending poll'))]);
      if (mode === 'throw') await assert.rejects(hub.cancelDeviceSignIn(id), /dispose failed/);
      else {
        await other.setPluginEnabled(pluginId, false);
        await hub.restorePersistedState();
      }
      await pending;
      assert.equal(polls, 1);
    }
    assert.equal(disposed, 1);
    assert.deepEqual(await scope.listKeys(), []);
    await assert.rejects(hub.pollDeviceSignIn(id), /device-sign-in-expired/);
    await hub.close();
  }
});

test('disabling a source waits for successful stops before revoking accounts and persisting the switch', async t => {
  const mediaStore = new ClientMediaStore(await libraryDatabase(t));
  const events: string[] = [];
  let busy = true;
  const plugin: SourcePlugin = {
    manifest: { id: 'cinema', name: 'Movies', version: '1.0.0', slot: 'source', sourceCapabilities: ['playback'] },
    async connect() {
      return { serverId: 's', serverName: 'Media', userId: 'a', playable: true, async signOut() { events.push('disconnect'); },
        async prepare() { return { id: 'movie', url: 'https://movies.test/video', audioIndices: [], subtitleIndices: [],
          hasAudio: false, audioTracks: [], qualities: [], selectedQualityId: 'original',
          externalSubtitles: [], isHls: false, playMethod: 'DirectPlay' }; },
        async update(_, event) { events.push(event); if (busy && event === 'stop') throw Error('busy'); } };
    },
  };
  const hub = createLibraryHub([plugin], '1', { mediaStore });
  const { slotId } = await hub.connectSlot({ pluginId: plugin.manifest.id, deviceId: 'test', values: {} });
  await hub.prepare('film', 0, [], true, { slotId });
  await assert.rejects(hub.setPluginEnabled(plugin.manifest.id, false), /stop-failed/);
  assert.deepEqual(events, ['stop']);
  assert.equal((await mediaStore.listPluginEnabledStates()).has(plugin.manifest.id), false);
  assert.equal((await hub.connectionOverview()).slots.length, 1);
  busy = false;
  await hub.setPluginEnabled(plugin.manifest.id, false);
  assert.deepEqual(events, ['stop', 'stop', 'disconnect']);
  assert.equal((await mediaStore.listPluginEnabledStates()).get(plugin.manifest.id), false);
  assert.equal((await mediaStore.listConnectionSlots()).length, 0);
  await hub.close();
});

test('only clear split streams with distinct authorized HTTP video resources can enter playback', async () => {
  const video = { qualityId: 'low', url: 'https://cdn.example/video', extension: 'mp4' };
  const stream: SourcePreparedStream = { id: 'opaque', selectedQualityId: 'low', url: 'http://server.example/audio',
    audioIndices: [3], subtitleIndices: [], hasAudio: true, audioTracks: [{ index: 3 }], externalSubtitles: [],
    isHls: false, playMethod: 'DirectPlay', qualities: [{ id: 'low', label: '360p', original: false, deliveryKind: 'preencoded' }],
    separateVideo: [video] };
  let override: Partial<SourcePreparedStream> = {}, stopped = 0;
  const plugin: SourcePlugin = {
    manifest: { id: 'split-source', name: 'Split', version: '1.0.0', slot: 'source', sourceCapabilities: ['playback'] },
    async connect() {
      return { serverId: 's', serverName: 'Media', userId: 'a', playable: true, async signOut() {},
        async prepare() { return { ...stream, ...override }; },
        async update(_, event) { if (event === 'stop') stopped++; } };
    },
  };
  const hub = createLibraryHub([plugin], '1');
  const { slotId } = await hub.connectSlot({ pluginId: plugin.manifest.id, deviceId: 'test', values: { address: 'http://server.example' } });
  const play = () => hub.prepare('film', 0, [], true, { slotId });
  for (override of [{ protectedContent: true }, { separateVideo: [video, video] }, { selectedQualityId: 'other' },
    ...[stream.url, 'file:///local', 'http://other.example/x', 'https://user:pw@server.example/x'].map(url => ({
      separateVideo: [{ ...video, url }],
    }))]) await assert.rejects(play(), /request/);
  assert.equal(stopped, 7);
  override = {};
  for (const qualityId of ['', ' ', '\t']) await assert.rejects(hub.prepare('film', 0, [], true, { slotId, qualityId }), /request/);
  for (const position of [NaN, -1, Infinity, Number.MAX_SAFE_INTEGER]) await assert.rejects(hub.prepare('film', position, [], true, { slotId }), /request/);
  assert.equal(stopped, 7);
  await assert.rejects(hub.prepare('film', 0, [], true, { slotId, qualityId: 'high' }), /response/);
  assert.equal(stopped, 8, 'a substituted selection is stopped before reaching the decoder');
  const session = await play();
  assert.deepEqual(session.separateVideo, [video]);
  await hub.update(session.id, 'stop', 0, true);
  await hub.close();
});

test('stream refresh is single-flight, account-bound and cannot retarget or revive a stopped player', async () => {
  const end = Date.now() + 60_000;
  const stream: SourcePreparedStream = { id: 'opaque', selectedQualityId: 'auto', mediaSourceId: 'edition',
    url: 'https://media.example/first', audioIndices: [3], subtitleIndices: [], hasAudio: true,
    audioTracks: [], externalSubtitles: [], isHls: false, playMethod: 'DirectPlay', qualities: [], expiresAtMs: end };
  const events: string[] = [];
  let refresh = Promise.withResolvers<SourcePreparedStream>();
  const plugin: SourcePlugin = {
    manifest: { id: 'leased-source', name: 'Leased', version: '1.0.0', slot: 'source', sourceCapabilities: ['playback'] },
    async connect({ user }) {
      return {
        serverId: 's', serverName: 'Media', userId: String(user), playable: true, async signOut() {},
        async prepare() { return { ...stream, sourcePluginId: 'source-emby' }; },
        async refreshStream(id) { events.push(user + '/renew/' + id); return refresh.promise; },
        async update(id, event) { events.push(user + '/' + event + '/' + id); },
      };
    },
  };
  const hub = createLibraryHub([plugin], '1');
  const connect = (user: string) => hub.connectSlot({ pluginId: plugin.manifest.id, deviceId: user,
    values: { user, address: 'https://media.example' } });
  const a = await connect('a'), b = await connect('b');
  const play = (slotId: string) => hub.prepare('film', 0, [], true, { slotId });
  const first = await play(a.slotId), other = await play(b.slotId);
  assert.notEqual(first.id, other.id);
  assert.ok(first.renewable);
  assert.equal(first.sourcePluginId, plugin.manifest.id);
  const next = { ...stream, sourcePluginId: 'source-jellyfin', url: 'https://cdn.example/second', expiresAtMs: end + 60_000 };
  const pending = [hub.refreshStream(first.id, end), hub.refreshStream(first.id, end)];
  refresh.resolve(next);
  const [renewed, shared] = await Promise.all(pending);
  assert.deepEqual(events, ['a/renew/opaque']);
  assert.deepEqual(renewed, shared);
  assert.equal(renewed!.id, first.id);
  assert.equal(renewed!.slotId, a.slotId);
  assert.equal(renewed!.sourcePluginId, plugin.manifest.id);
  assert.equal(renewed!.url, next.url);
  await assert.rejects(hub.refreshStream(first.id, end), /request/);
  for (const change of [{ id: 'other' }, { selectedQualityId: 'uhd' }, { mediaSourceId: 'another' },
    { expiresAtMs: end }, { protectedContent: true }, { url: 'file:///local' }, { audioIndex: 9 }]) {
    refresh = Promise.withResolvers<SourcePreparedStream>();
    refresh.resolve({ ...next, ...change });
    await assert.rejects(hub.refreshStream(other.id, end), /request/);
  }
  refresh = Promise.withResolvers<SourcePreparedStream>();
  const late = hub.refreshStream(other.id, end);
  await hub.update(other.id, 'stop', 5, true);
  refresh.resolve(next);
  await assert.rejects(late, /request/);
  assert.equal(events.at(-1), 'b/stop/opaque');
  await hub.close();
  assert.equal(events.at(-1), 'a/stop/opaque');
});

test('device sign-in keeps the challenge in the hub and commits an approved slot only once', async () => {
  const backend = createMemoryBackend();
  let approved = false, polls = 0, waits = false;
  const plugin: SourcePlugin = {
    manifest: { id: 'pairable-source', name: 'Pairable source', slot: 'source', version: '1.0.0',
      sourceCapabilities: ['deviceSignIn', 'playback'] },
    async connect() { throw new Error('Unexpected password sign-in'); },
    async beginDeviceSignIn(_values, context) {
      await context.storage.set('private-challenge', 'proof');
      return {
        code: '123456', expiresAtMs: Date.now() + 60_000, pollIntervalMs: 3000,
        async poll(signal) {
          polls++;
          if (waits) await new Promise<void>((_resolve, reject) => {
            signal.addEventListener('abort', () => reject(new Error('cancelled')), { once: true });
          });
          if (!approved) return;
          return { serverId: 'paired', serverName: 'Paired', userId: 'viewer', playable: true, async signOut() {} };
        },
      };
    },
  };
  const hub = createLibraryHub([plugin], '1', { storageBackend: backend });
  const request = { pluginId: plugin.manifest.id, values: { address: 'https://library.invalid' }, deviceId: 'pairing-device' };
  const first = await hub.beginDeviceSignIn(request);
  assert.deepEqual(Object.keys(first).sort(), ['code', 'expiresAtMs', 'id', 'pollIntervalMs', 'verificationUrl']);
  assert.equal(await hub.pollDeviceSignIn(first.id), undefined);
  assert.deepEqual((await hub.listSlots()).slots, []);

  waits = true;
  const cancelled = hub.pollDeviceSignIn(first.id);
  const rejected = assert.rejects(cancelled, /cancelled/);
  await hub.cancelDeviceSignIn(first.id);
  await rejected;
  assert.equal((await backend.keys('')).length, 0);
  await assert.rejects(hub.pollDeviceSignIn(first.id), /device-sign-in-expired/);

  waits = false;
  approved = true;
  const second = await hub.beginDeviceSignIn(request);
  const [slot, duplicate] = await Promise.all([hub.pollDeviceSignIn(second.id), hub.pollDeviceSignIn(second.id)]);
  assert.equal(slot?.slotId, second.id);
  assert.equal(slot, duplicate);
  assert.deepEqual((await hub.listSlots()).slots, [slot]);
  assert.equal(polls, 3);
});

function authorizedStream(id: string): SourcePreparedStream {
  return { id, url: 'https://media.test/play/' + id, audioIndices: [0], subtitleIndices: [], hasAudio: true,
    audioTracks: [{ index: 0 }], qualities: [], selectedQualityId: 'original',
    externalSubtitles: [], isHls: false, playMethod: 'DirectPlay' };
}

test('a late allocation cannot replace or stop an active session across video, live TV and account boundaries', { timeout: 5000 }, async t => {
  const entered = Promise.withResolvers<void>(), finish = Promise.withResolvers<void>();
  let closing = Promise.withResolvers<void>(), stopped = Promise.withResolvers<void>();
  const events: string[] = [];
  const plugin: SourcePlugin = {
    manifest: { id: 'media', name: 'Media', version: '1', slot: 'source', sourceCapabilities: ['playback', 'liveTvDvr'] },
    async connect({ username }) {
      return { serverId: 's', serverName: 'Media', userId: String(username), accountKind: 'user', playable: true,
        async signOut() {}, async listChannels() { return []; }, async epgGrid() { return []; },
        async prepareLiveChannel() { return authorizedStream('shared'); },
        async prepare(id) {
          if (id === 'late') { entered.resolve(); await finish.promise; }
          if (id === 'broken') return { ...authorizedStream('shared'), timelineStartMs: -1 };
          return authorizedStream(id === 'empty' ? '  ' : 'shared');
        },
        async update(id, event) {
          events.push([username, id, event].join('/'));
          if (username === 'one' && event === 'stop') { closing.resolve(); await stopped.promise; }
        } };
    },
  };
  const hub = createLibraryHub([plugin], '1');
  t.after(() => { finish.resolve(); stopped.resolve(); return hub.close(); });
  const connect = (username: string) => hub.connectSlot({ pluginId: 'media', deviceId: 'tv-' + username,
    values: { address: 'https://media.test/', username } });
  const first = await connect('one'), second = await connect('two');
  const film = (id: string) => hub.prepare(id, 0, [], true, { slotId: first.slotId });
  const channel = () => hub.prepareLiveChannel(first.slotId, 'station', [], true);
  await assert.rejects(film('empty'), /response/);
  const late = assert.rejects(film('late'), /response/);
  await entered.promise;
  const current = await channel();
  await hub.update(current.id, 'start', 0, false);
  const other = await hub.prepare('film', 0, [], true, { slotId: second.slotId });
  finish.resolve();
  await late;
  await assert.rejects(film('broken'), /response/);
  await hub.update(current.id, 'progress', 3, true);
  await hub.update(other.id, 'stop', 0, true);
  assert.deepEqual(events, ['one/shared/start', 'one/shared/progress', 'two/shared/stop']);
  const close = hub.update(current.id, 'stop', 3, true);
  await closing.promise;
  await assert.rejects(film('new'), /response/);
  stopped.resolve();
  await close;
  // An unusable response also owns its ID until cleanup completes, even
  // though the host never published a stream to the player.
  closing = Promise.withResolvers<void>();
  stopped = Promise.withResolvers<void>();
  const invalid = assert.rejects(film('broken'), /request/);
  await closing.promise;
  await assert.rejects(channel(), /response/);
  stopped.resolve();
  await invalid;
  const next = await film('new');
  await assert.rejects(channel(), /response/);
  await hub.update(next.id, 'stop', 0, true);
  assert.deepEqual(events.slice(3), ['one/shared/stop', 'one/shared/stop', 'one/shared/stop']);
});

test('a late tuner rejection distinguishes player cancellation from account shutdown across plugin runtimes', { timeout: 5000 }, async () => {
  for (const byPlayer of [true, false]) {
    const entered = Promise.withResolvers<void>();
    const events: string[] = [];
    const plugin: SourcePlugin = {
      manifest: { id: 'media', name: 'Media', version: '1', slot: 'source', sourceCapabilities: ['playback', 'liveTvDvr'] },
      async connect() {
        return { serverId: 's', serverName: 'Media', userId: 'one', accountKind: 'user', playable: true,
          async prepare(id) { return authorizedStream(id); }, async update() { events.push('update'); },
          async listChannels() { return []; }, async epgGrid() { return []; }, async signOut() {},
          async prepareLiveChannel(_id, _supported, _decoder, signal) {
            assert.ok(signal);
            entered.resolve();
            await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }));
            events.push('released');
            throw Error('The operation was aborted');
          } };
      },
    };
    const hub = createLibraryHub([plugin], '1');
    const { slotId } = await hub.connectSlot({ pluginId: 'media', deviceId: 'tv', values: { address: 'https://media.test/', username: 'one' } });
    const caller = new AbortController();
    const reason = new Error('channel changed');
    const rejected = assert.rejects(hub.prepareLiveChannel(slotId, 'station', [], true, caller.signal),
      (error: unknown) => byPlayer ? error === reason : error instanceof Error && error.message === 'request');
    await entered.promise;
    if (byPlayer) caller.abort(reason);
    else await hub.close();
    await rejected;
    if (byPlayer) await hub.close();
    assert.deepEqual(events, ['released']);
  }
});

test('a late live input probe cannot describe another account or the next use of the same source session id', async t => {
  let release!: () => void, entered!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  const started = new Promise<void>(resolve => { entered = resolve; });
  const reads: string[] = [];
  const plugin: SourcePlugin = {
    manifest: { id: 'media', name: 'Media', version: '1', slot: 'source', sourceCapabilities: ['playback', 'liveTvDvr'] },
    async connect({ username }) {
      return { serverId: 's', serverName: 'Media', userId: String(username), accountKind: 'user', playable: true,
        async signOut() {}, async update() {}, async listChannels() { return []; }, async epgGrid() { return []; },
        async prepareLiveChannel(id) { return { ...authorizedStream('shared'), protectedContent: id === 'protected' }; },
        async prepare() { return authorizedStream('shared'); },
        async liveMedia(id) {
          reads.push(String(username) + '/' + id);
          if (reads.length === 1) { entered(); await pending; }
          return { videoCodec: 'av1', width: -1, height: 1080, raw: 'private', tracks: [
            { index: -1, kind: 'audio' as const }, { index: 3, kind: 'audio' as const, language: 'eng', path: 'private' }] };
        } };
    },
  };
  const hub = createLibraryHub([plugin], '1');
  t.after(() => { release(); return hub.close(); });
  const connect = (username: string) => hub.connectSlot({ pluginId: plugin.manifest.id, deviceId: 'tv-' + username,
    values: { address: 'https://media.test/', username } });
  const first = await connect('one'), second = await connect('two');
  const open = (slot: string, channel: string) => hub.prepareLiveChannel(slot, channel, [], true);
  const old = await open(first.slotId, 'station');
  const late = hub.liveMedia(old.id);
  await started;
  await hub.update(old.id, 'stop', 0, true);
  const current = await open(second.slotId, 'station');
  release();
  assert.equal(await late, undefined);
  assert.equal(await hub.liveMedia(old.id), undefined);
  const input = await hub.liveMedia(current.id);
  assert.equal(input?.videoCodec, 'av1');
  assert.equal(input?.width, undefined);
  assert.deepEqual(input?.tracks.map(track => track.index), [3]);
  assert.ok(!JSON.stringify(input).includes('private'));
  await hub.update(current.id, 'stop', 0, true);
  for (const prepare of [() => open(second.slotId, 'protected'), () => hub.prepare('movie', 0, [], true, { slotId: second.slotId })]) {
    const stream = await prepare();
    assert.equal(await hub.liveMedia(stream.id), undefined);
    await hub.update(stream.id, 'stop', 0, true);
  }
  assert.deepEqual(reads, ['one/shared', 'two/shared']);
});

test('download grants follow the active transfer service across login, offline restore and account changes', async t => {
  for (const downloadTransport of ['native', 'stream', undefined, 'unavailable'] as const) {
    // The TV host has a native API transport but uses the default streaming download path.
    const nativeTransport = downloadTransport !== 'stream';
    const native = downloadTransport === 'native', available = downloadTransport !== 'unavailable';
    const mediaStore = new ClientMediaStore(await libraryDatabase(t));
    const pauses: string[] = [], requests: string[] = [];
    let methods = native ? 'native' : 'stream', offline = false;
    function session(): SourceSession {
      const offered = methods;
      return {
        address: 'https://files.test/library', serverId: 'files', serverName: 'Files',
        userId: 'viewer', accountKind: 'user', playable: true, async signOut() {},
        async reviewAccess() { return { reload: offered !== methods }; },
        ...(offered === 'native' || offered === 'both') && {
          async downloadSource(item, version, stream) {
            requests.push(['native', item, version, stream].join('/'));
            return { url: 'https://files.test/library/original', headers: {} };
          },
        },
        ...(offered === 'stream' || offered === 'both') && {
          async openDownload(item, version, request) {
            requests.push(['stream', item, version, request.mediaSourceId].join('/'));
            return new Response('original');
          },
        },
      };
    }
    const plugin: SourcePlugin = {
      manifest: { id: 'alternate-files', name: 'Files', version: '1', slot: 'source', sourceCapabilities: ['playback', 'offlineDownload'] },
      async connect() { return session(); },
      async restore() { if (offline) throw Error('unreachable'); return session(); },
    };
    const start = () => createLibraryHub([plugin], '1', {
      mediaStore, nativeTransport, downloadTransport, async pauseDownloads(id) { pauses.push(id); },
    });
    const first = start();
    const slot = await first.connectSlot({ pluginId: plugin.manifest.id, deviceId: 'device', values: {} });
    assert.equal(slot.capabilities.includes('offlineDownload'), available);
    await first.close();
    const hub = start(), id = slot.slotId;
    try {
      async function verify(admitted: boolean) {
        const scope = await hub.connectionOverview();
        assert.deepEqual(accessibleMediaSlots(scope, 'downloads').map(s => s.slotId), admitted ? [id] : []);
        assert.equal((await mediaStore.listConnectionSlots())[0]?.capabilities.includes('offlineDownload'), admitted);
        const local = hub.readOffline(id, async current => current());
        if (admitted) assert.equal(await local, true);
        else await assert.rejects(local, /forbidden/);
      }
      const transfer = async () => native
        ? (await hub.downloadSource(id, 'film', 'file', 'edition')).url
        : (await hub.openDownload(id, 'film', 'file', { signal: t.signal, mediaSourceId: 'edition' })).text();
      offline = true;
      await hub.restorePersistedState();
      await verify(available);
      await assert.rejects(transfer, /unauthorized/);
      offline = false;
      await hub.restorePersistedState();
      await verify(available);
      if (available) assert.equal(await transfer(), native ? 'https://files.test/library/original' : 'original');
      else await assert.rejects(transfer, /forbidden/);
      for (const offer of [native ? 'stream' : 'native', 'both', 'none']) {
        methods = offer;
        assert.equal(await hub.refreshAccess(id), true);
        const admitted = available && methods === 'both';
        await verify(admitted);
        if (admitted) await transfer();
        else await assert.rejects(transfer, /forbidden/);
      }
      assert.deepEqual(requests, available ? Array(2).fill((native ? 'native' : 'stream') + '/film/file/edition') : []);
      assert.deepEqual(pauses, available ? [id, id] : []);
    } finally { await hub.close(); }
  }
});

test('download methods alone grant no access to an anonymous or undeclared source', async t => {
  for (const anonymous of [false, true]) {
    const plugin: SourcePlugin = {
      manifest: { id: 'guest-files', name: 'Files', version: '1', slot: 'source',
        sourceCapabilities: anonymous ? ['playback', 'offlineDownload'] : ['playback'] },
      async connect() {
        return { serverId: 'files', serverName: 'Files', userId: 'id', accountKind: anonymous ? 'anonymous' : 'user',
          playable: true, async signOut() {},
          async openDownload() { throw Error('unexpected transfer'); },
          async downloadSource() { throw Error('unexpected transfer'); } };
      },
    };
    for (const downloadTransport of ['native', 'stream'] as const) {
      const hub = createLibraryHub([plugin], '1', { downloadTransport });
      try {
        const slot = await hub.connectSlot({ pluginId: plugin.manifest.id, deviceId: 'device', values: {} });
        assert.ok(!slot.capabilities.includes('offlineDownload'));
        await assert.rejects(hub.downloadSource(slot.slotId, 'film', 'file'), /forbidden/);
        await assert.rejects(hub.openDownload(slot.slotId, 'film', 'file', { signal: t.signal }), /forbidden/);
      } finally { await hub.close(); }
    }
  }
});

test('waiting playback work never switches accounts and local resume writes retain their original admission', async t => {
  const mediaStore = new ClientMediaStore(await libraryDatabase(t));
  const plugin: SourcePlugin = {
    manifest: { id: 'media', name: 'Media', version: '1', slot: 'source', sourceCapabilities: ['playback', 'offlineDownload'] },
    async connect({ username }) {
      return { serverId: 's', serverName: 'Media', userId: String(username), accountKind: 'user', playable: true,
        async openDownload() { return new Response('media'); },
        async signOut() {}, async prepare(id) { return authorizedStream(id); }, async update() {} };
    },
  };
  const hub = createLibraryHub([plugin], '1', { mediaStore });
  t.after(() => hub.close());
  const connect = (username: string) => hub.connectSlot({ pluginId: 'media', deviceId: 'tv', values: { username } });
  const first = await connect('first'), second = await connect('second');
  await hub.selectSlot(first.slotId);
  const blocked = Promise.withResolvers<void>(), ran: string[] = [];
  const start = (id: string) => async () => { ran.push(id); return id; };
  const stale = assert.rejects(hub.withPlaybackTurn(blocked.promise, undefined, start('wrong-account')), /forbidden/);
  const selected = hub.withPlaybackTurn(blocked.promise, first.slotId, start('explicit'));
  const local = hub.withPlaybackTurn(blocked.promise, first.slotId, start('offline'), 'downloads');
  await hub.selectSlot(second.slotId);
  assert.deepEqual(ran, []);
  blocked.resolve();
  await stale;
  assert.deepEqual(await Promise.all([selected, local]), ['explicit', 'offline']);
  const deleting = Promise.withResolvers<void>();
  const late = assert.rejects(hub.withPlaybackTurn(deleting.promise, first.slotId, start('deleted'), 'downloads'), /forbidden/);
  await mediaStore.deleteConnectionSlot(first.slotId);
  deleting.resolve();
  await late;
  assert.deepEqual(ran, ['explicit', 'offline']);
});

test('a provider owns code syntax and locking its account revokes an ongoing approval even across unlock', async t => {
  const mediaStore = new ClientMediaStore(await libraryDatabase(t));
  const entered = Promise.withResolvers<AbortSignal>(), finish = Promise.withResolvers<void>();
  const deviceApproval = { input: 'text' as const, length: 8 };
  const received: string[] = [];
  const plugin: SourcePlugin = {
    manifest: { id: 'approval-source', name: 'Approval', version: '1.0.0', slot: 'source', deviceApproval,
      sourceCapabilities: ['playback', 'profileLock', 'approveDeviceSignIn'] },
    async connect() {
      return {
        serverId: 's', serverName: 'Approval', userId: 'u', accountKind: 'user', playable: true,
        async profileLockEnabled() { return true; }, async setProfileLock() {},
        async verifyProfilePin(pin) { return pin === '7412' ? 'accepted' : 'rejected'; },
        async signOut() {},
        async approveDeviceSignIn(code, signal) {
          assert.ok(signal);
          received.push(code);
          entered.resolve(signal);
          await finish.promise;
        },
      };
    },
  };
  const hub = createLibraryHub([plugin], '1', { mediaStore });
  t.after(() => { finish.resolve(); return hub.close(); });
  const { slotId } = await hub.connectSlot({ pluginId: plugin.manifest.id, deviceId: 'tv', values: {} });
  assert.deepEqual((await hub.listPlugins())[0]?.deviceApproval, deviceApproval);
  assert.equal(await hub.setProfileLock(slotId, '7412'), 'accepted');
  for (const code of ['', 'ABC', '123456789', 'Ab-cD\t42', ' '.repeat(256) + 'Ab-cD 42']) {
    await assert.rejects(hub.approveDeviceSignIn(slotId, code), /invalid-device-code/);
  }
  const pending = hub.approveDeviceSignIn(slotId, ' Ab-cD 42 ');
  const signal = await Promise.race([entered.promise, pending.then(() => assert.fail('Unexpected approval'))]);
  assert.equal(signal.aborted, false);
  await assert.rejects(hub.approveDeviceSignIn(slotId, '12345678'), /configuration-changed/);
  await hub.lockProfiles();
  assert.equal(signal.aborted, true);
  assert.equal(await hub.unlockProfile(slotId, '7412'), 'accepted');
  finish.resolve();
  await assert.rejects(pending, /forbidden/);
  await hub.approveDeviceSignIn(slotId, 'Café😀123');
  assert.deepEqual(received, ['Ab-cD 42', 'Café😀123']);
});

test('locking a profile cuts off video, tuners, music reservations and metadata even after a new unlock', async t => {
  const mediaStore = new ClientMediaStore(await libraryDatabase(t));
  const entered = Promise.withResolvers<void>(), finish = Promise.withResolvers<void>();
  const network = Promise.withResolvers<void>(), detected = Promise.withResolvers<void>();
  const seen: string[] = [], events: string[] = [];
  async function wait(id: string) {
    seen.push(id);
    if (seen.length === 7) entered.resolve();
    await finish.promise;
    return authorizedStream(id);
  }
  const plugin: SourcePlugin = {
    manifest: { id: 'media', name: 'Media', version: '1', slot: 'source',
      sourceCapabilities: ['playback', 'profileLock', 'liveTvDvr', 'music'] },
    async connect() {
      return {
        serverId: 's', serverName: 'Media', userId: 'u', accountKind: 'user', playable: true,
        async profileLockEnabled() { return true; }, async setProfileLock() {},
        async verifyProfilePin(pin) { return pin === '7412' ? 'accepted' : 'rejected'; },
        async signOut() {}, async listChannels() { return []; }, async epgGrid() { return []; },
        async browseArtists() { return { entries: [], next: null }; },
        async browseAlbums() { await wait('album'); return { entries: [{ id: '1', title: 'Private' }], next: null }; },
        async browseTracks() { return { entries: [], next: null }; }, async albumTracks() { return []; },
        async lyrics() { await wait('lyrics'); return [{ text: 'Private' }]; },
        async prepareTrack(id) { return id === 'current' ? authorizedStream('reused') : wait(id); },
        prepareNextTrack: wait, prepare: wait, prepareLiveChannel: wait,
        async update(id, event) { events.push(id + '/' + event); },
      };
    },
  };
  const hub = createLibraryHub([plugin], '1', { mediaStore, qualityNetwork: async () => {
    network.resolve(); await detected.promise; return 'metered';
  } });
  t.after(() => { finish.resolve(); detected.resolve(); return hub.close(); });
  const { slotId } = await hub.connectSlot({ pluginId: plugin.manifest.id, deviceId: 'tv', values: {} });
  await hub.setProfileLock(slotId, '7412');
  await hub.saveMusicQueue({ entries: [{ slotId, key: 1, track: { id: 'song', title: 'Private', duration: 40, position: 0 } }],
    position: 3, current: 1 });
  const queued = Promise.withResolvers<void>();
  const loadQueue = mediaStore.readMusicQueue.bind(mediaStore);
  const reading = t.mock.method(mediaStore, 'readMusicQueue', async () => {
    const saved = await loadQueue();
    queued.resolve();
    await finish.promise;
    return saved;
  });
  const restoring = hub.loadMusicQueue();
  const reserve = (id: string) => hub.prepareTrack(id, [], slotId, { positionMs: 0, prefetch: true });
  const waiting = [hub.prepare('film', 4, [], true, { slotId }), hub.prepareLiveChannel(slotId, 'live', [], true),
    hub.prepareTrack('song', [], slotId), reserve('next')].map(request => assert.rejects(request, /request/));
  waiting.push(assert.rejects(reserve('reused'), /response/), assert.rejects(hub.lyrics('song', slotId), /forbidden/),
    assert.rejects(hub.browseAlbums('', 0, slotId), /forbidden/));
  await Promise.race([Promise.all([entered.promise, queued.promise]), ...waiting]);
  const queuedTurn = () => assert.rejects(hub.withPlaybackTurn(finish.promise, slotId, () => reserve('obsolete')), /forbidden/);
  waiting.push(queuedTurn());
  await hub.lockProfiles();
  waiting.push(queuedTurn());
  assert.equal(await hub.unlockProfile(slotId, '7412'), 'accepted');
  const current = await hub.prepareTrack('current', [], slotId);
  await hub.update(current.id, 'start', 0, false);
  finish.resolve();
  await Promise.all(waiting);
  assert.deepEqual((await restoring).entries, []);
  reading.mock.restore();
  assert.equal((await hub.loadMusicQueue()).entries[0]?.track.title, 'Private');
  assert.deepEqual(events.sort(), ['film/stop', 'live/stop', 'next/stop', 'reused/start', 'song/stop']);
  await hub.update(current.id, 'progress', 3, false);
  assert.equal(events.at(-1), 'reused/progress');

  await hub.setQualityDefaults({ ...await hub.qualityDefaults(), meteredVideo: 'medium' });
  const preflight = assert.rejects(hub.prepareLiveChannel(slotId, 'late', [], true), /forbidden/);
  await Promise.race([network.promise, preflight]);
  await hub.lockProfiles();
  assert.equal(await hub.unlockProfile(slotId, '7412'), 'accepted');
  detected.resolve();
  await preflight;
  assert.equal(events.at(-1), 'reused/stop');
  await mediaStore.deleteConnectionSlot(slotId);
  assert.deepEqual((await hub.loadMusicQueue()).entries, []);
  await assert.rejects(hub.prepareTrack('deleted', [], slotId), /forbidden/);
  await assert.rejects(hub.lyrics('song', slotId), /forbidden/);
  assert.equal(seen.length, 7);
});

test('a late allocation belongs to the disable transaction until its stop succeeds', async t => {
  const mediaStore = new ClientMediaStore(await libraryDatabase(t));
  const entered = Promise.withResolvers<void>(), finish = Promise.withResolvers<void>();
  const events: string[] = [];
  let busy = true;
  const plugin: SourcePlugin = {
    manifest: { id: 'media', name: 'Media', version: '1', slot: 'source', sourceCapabilities: ['playback'] },
    async connect() {
      return { serverId: 's', serverName: 'Media', userId: 'u', playable: true,
        async signOut() { events.push('disconnect'); },
        async prepare(id) { entered.resolve(); await finish.promise; return authorizedStream(id); },
        async update(id, event) { events.push(id + '/' + event); if (busy) throw Error('busy'); } };
    },
  };
  const hub = createLibraryHub([plugin], '1', { mediaStore });
  t.after(() => { finish.resolve(); return hub.close(); });
  const { slotId } = await hub.connectSlot({ pluginId: plugin.manifest.id, deviceId: 'tv', values: {} });
  const pending = assert.rejects(hub.prepare('movie', 0, [], true, { slotId }), /request/);
  await Promise.race([entered.promise, pending]);
  const disabled = assert.rejects(hub.setPluginEnabled(plugin.manifest.id, false), /stop-failed/);
  finish.resolve();
  await Promise.all([pending, disabled]);
  assert.deepEqual(events, ['movie/stop']);
  assert.equal((await mediaStore.listConnectionSlots()).length, 1);
  busy = false;
  await hub.setPluginEnabled(plugin.manifest.id, false);
  assert.deepEqual(events, ['movie/stop', 'movie/stop', 'disconnect']);
  assert.equal((await mediaStore.listConnectionSlots()).length, 0);
});

test('replacement credentials are promoted only after the previous session returns late allocations', async t => {
  const mediaStore = new ClientMediaStore(await libraryDatabase(t));
  const entered = Promise.withResolvers<void>(), finish = Promise.withResolvers<void>(), draining = Promise.withResolvers<void>();
  const events: string[] = [];
  const plugin: SourcePlugin = {
    manifest: { id: 'media', name: 'Media', version: '1', slot: 'source', sourceCapabilities: ['playback'] },
    async connect({ password }, { storage }) {
      await storage.set('token', String(password));
      return { serverId: 's', serverName: 'Media', userId: 'u', playable: true,
        async signOut() { events.push('disconnect'); },
        async dispose() { events.push(String(password) + '/disposed'); },
        async prepare(id) {
          if (id === 'waiting') { entered.resolve(); await finish.promise; }
          return authorizedStream(id);
        },
        async update(id, event) {
          events.push([await storage.get('token'), event, id].join('/'));
          if (id === 'current') draining.resolve();
        } };
    },
  };
  const hub = createLibraryHub([plugin], '1', { mediaStore });
  t.after(() => { finish.resolve(); return hub.close(); });
  const connect = (password: string, reauthenticateSlotId?: string) =>
    hub.connectSlot({ pluginId: plugin.manifest.id, deviceId: 'tv', values: { password }, reauthenticateSlotId });
  const { slotId } = await connect('first');
  const prepare = (id: string) => hub.prepare(id, 0, [], true, { slotId });
  await prepare('current');
  const pending = assert.rejects(prepare('waiting'), /request/);
  await Promise.race([entered.promise, pending]);
  const turn = Promise.withResolvers<void>();
  const obsolete = assert.rejects(hub.withPlaybackTurn(turn.promise, slotId, () => prepare('obsolete')), /forbidden/);
  const replacement = connect('second', slotId);
  await Promise.race([draining.promise, replacement]);
  await assert.rejects(prepare('during'), /closed|forbidden/);
  assert.deepEqual(events, ['first/stop/current']);
  finish.resolve();
  await Promise.all([pending, replacement]);
  turn.resolve();
  await obsolete;
  const active = await hub.withPlaybackTurn(turn.promise, slotId, () => prepare('new'));
  await hub.update(active.id, 'start', 1, false);
  assert.deepEqual(events, ['first/stop/current', 'first/stop/waiting', 'first/disposed', 'second/start/new']);
});

test('only an active video can read in-scope subtitle fonts under its current playback authorization', async t => {
  const root = 'https://media.test/library/', expiry = Date.now() + 60_000;
  const entered = Promise.withResolvers<void>(), finish = Promise.withResolvers<void>();
  const calls: string[] = [];
  let version = 1;
  const plugin: SourcePlugin = {
    manifest: { id: 'media', name: 'Media', version: '1', slot: 'source', sourceCapabilities: ['playback', 'liveTvDvr', 'music'] },
    async connect() {
      return { serverId: 's', serverName: 'Media', address: root, userId: 'u', playable: true, async signOut() {}, async update() {},
        async listChannels() { return []; }, async epgGrid() { return []; },
        async browseArtists() { return { entries: [], next: null }; },
        async browseAlbums() { return { entries: [], next: null }; },
        async browseTracks() { return { entries: [], next: null }; }, async albumTracks() { return []; },
        async prepareTrack(id) { return authorizedStream(id); }, async prepareLiveChannel(id) { return authorizedStream(id); },
        async prepare(id) { return { ...authorizedStream(id), protectedContent: id === 'locked', expiresAtMs: expiry }; },
        async refreshStream(id) {
          version++;
          return { ...authorizedStream(id), expiresAtMs: expiry + 60_000 };
        },
        async subtitleFonts(id) {
          calls.push(id);
          const url = root + 'edition?grant=' + version;
          if (version === 1) { entered.resolve(); await finish.promise; }
          return [
            { url, attachment: true, fileName: 'caption.ttf' }, { url: root + 'fallback', size: 1024 },
            { url: 'https://media.test/library-two/file.ttf', attachment: true },
            { url: 'https://other.test/library/file.ttf', attachment: true },
            { url: root + 'private%2fother', size: 128 }, { url: root + 'invalid', size: -1 },
          ];
        },
      };
    },
  };
  const hub = createLibraryHub([plugin], '1');
  t.after(() => { finish.resolve(); return hub.close(); });
  const { slotId } = await hub.connectSlot({ pluginId: plugin.manifest.id, deviceId: 'tv', values: { address: root } });
  for (const stream of [await hub.prepareTrack('audio', [], slotId), await hub.prepareLiveChannel(slotId, 'live', [], true),
    await hub.prepare('locked', 0, [], true, { slotId })]) {
    assert.deepEqual(await hub.subtitleFonts(stream.id), []);
    await hub.update(stream.id, 'stop', 0, true);
  }
  assert.deepEqual(calls, []);
  const { id } = await hub.prepare('film', 0, [], true, { slotId });
  const first = hub.subtitleFonts(id);
  await Promise.race([entered.promise, first.then(() => assert.fail('The source must receive the video session'))]);
  await hub.refreshStream(id, expiry);
  finish.resolve();
  assert.deepEqual(await first, []);
  assert.deepEqual(await hub.subtitleFonts(id), [
    { url: root + 'edition?grant=2', attachment: true, fileName: 'caption.ttf' }, { url: root + 'fallback', size: 1024 },
  ]);
  const clock = t.mock.method(Date, 'now', () => expiry + 60_000);
  try { assert.deepEqual(await hub.subtitleFonts(id), []); } finally { clock.mock.restore(); }
  await hub.update(id, 'stop', 0, true);
  assert.deepEqual(await hub.subtitleFonts(id), []);
  assert.deepEqual(calls, ['film', 'film']);
});

test('a sign-in input cannot grant font access when the plugin did not declare a session address', async t => {
  let requests = 0;
  const plugin: SourcePlugin = {
    manifest: { id: 'media', name: 'Media', version: '1', slot: 'source', sourceCapabilities: ['playback'] },
    async connect() {
      return { serverId: 's', serverName: 'Media', userId: 'u', playable: true, async signOut() {}, async update() {},
        async prepare(id) { return authorizedStream(id); },
        async subtitleFonts() { requests++; return [{ url: 'https://media.test/font', attachment: true }]; } };
    },
  };
  const hub = createLibraryHub([plugin], '1');
  t.after(() => hub.close());
  const { slotId } = await hub.connectSlot({ pluginId: plugin.manifest.id, deviceId: 'tv', values: { address: 'https://media.test' } });
  const { id } = await hub.prepare('film', 0, [], true, { slotId });
  assert.deepEqual(await hub.subtitleFonts(id), []);
  assert.equal(requests, 0);
  await hub.update(id, 'stop', 0, true);
});

test('proxy settings require a signed-in profile that can prepare and renew delegated windows', async t => {
  const expiry = Date.now() + 120_000;
  const route = { endpoint: 'https://media.test/windows', windowParameter: 'extent', tracksParameter: 'select' };
  const stream = (id: string, expiresAtMs: number) => ({ ...authorizedStream(id), expiresAtMs, rangeHeaders,
    matroskaWindows: id === 'static' ? route : { ...route, expiresAtMs } });
  const writes: string[] = [];
  const plugin: SourcePlugin = {
    manifest: { id: 'alternate', name: 'Alternate', version: '1', slot: 'source',
      sourceCapabilities: ['playback', 'externalMatroskaProxy'] },
    async connect({ username }) {
      return { serverId: String(username), serverName: 'Media', userId: username === 'no-id' ? undefined : 'u',
        accountKind: username === 'guest' ? 'anonymous' : undefined, playable: true, playbackAllowed: username !== 'denied',
        async signOut() {}, async update() {},
        prepare: username === 'no-prepare' ? undefined : async id => stream(id, expiry),
        async refreshStream(id) { return stream(id, expiry + 60_000); },
        renewMatroskaWindows: username === 'no-renew' ? undefined : async () => ({ ...route, expiresAtMs: expiry }),
        matroskaProxyBase: username === 'no-setting' ? undefined : async value => {
          writes.push(String(username));
          return value ?? null;
        } };
    },
  };
  const unlisted: SourcePlugin = { ...plugin, manifest: { ...plugin.manifest, id: 'unlisted', sourceCapabilities: ['playback'] } };
  const hub = createLibraryHub([plugin, unlisted], '1');
  t.after(() => hub.close());
  const connect = (username: string) => hub.connectSlot({ pluginId: username === 'unlisted' ? 'unlisted' : 'alternate',
    deviceId: 'device', values: { username } });
  const base = 'https://edge.test/';
  const full = await connect('full');
  assert.ok(full.capabilities.includes('externalMatroskaProxy'));
  assert.equal(await hub.matroskaProxyBase(full.slotId, base), base);
  const restricted = async (name: string) => {
    const slot = await connect(name);
    assert.equal(slot.capabilities.includes('externalMatroskaProxy'), false, name);
    await assert.rejects(hub.matroskaProxyBase(slot.slotId, base), /forbidden/);
    return slot;
  };
  for (const name of ['no-id', 'guest', 'denied', 'no-setting', 'no-prepare', 'unlisted']) await restricted(name);
  const noRenewal = await restricted('no-renew');
  assert.deepEqual(writes, ['full']);
  for (const id of ['static', 'delegated']) {
    const prepared = await hub.prepare(id, 0, [], true, { slotId: noRenewal.slotId });
    const refreshed = await hub.refreshStream(prepared.id, expiry);
    for (const result of [prepared, refreshed]) {
      assert.deepEqual(result.matroskaWindows, id === 'static' ? route : undefined);
      assert.deepEqual(result.rangeHeaders, rangeHeaders);
      assert.equal(result.url, authorizedStream(id).url);
    }
    assert.equal(await hub.renewMatroskaWindows(prepared.id), undefined);
    await hub.update(prepared.id, 'stop', 0, true);
  }
});

test('a source must bind unambiguous response fields before publishing a filtered stream', async t => {
  const stopped: string[] = [];
  const expiry = Date.now() + 120_000;
  let renewFields: SourcePreparedStream['rangeHeaders'];
  const ticket = { endpoint: 'https://media.test/windows?signature=first', expiresAtMs: expiry,
    windowParameter: 'extent', tracksParameter: 'select' };
  let replacement = { ...ticket };
  const fields = [undefined, { ...rangeHeaders, delivery: '' }, { ...rangeHeaders, delivery: 'x-\nvalue' },
    { ...rangeHeaders, storageOrigin: 'Date' }, { ...rangeHeaders, storageOrigin: rangeHeaders.delivery.toLowerCase() },
    { ...rangeHeaders, sourceTag: rangeHeaders.rawBytes.toLowerCase() }, { ...rangeHeaders, windowRange: 'Content-Range' },
    { ...rangeHeaders, sourceModified: 'ETag' }, { ...rangeHeaders, tracks: 'bad header' }];
  const plugin: SourcePlugin = {
    manifest: { id: 'alternate', name: 'Alternate', version: '1', slot: 'source', sourceCapabilities: ['playback'] },
    async connect() {
      return { serverId: 's', serverName: 'Media', userId: 'u', playable: true, async signOut() {},
        async prepare(id) {
          if (id === 'plain') return authorizedStream(id);
          return { ...authorizedStream(id), expiresAtMs: expiry, rangeHeaders: id === 'valid' ? rangeHeaders : fields[Number(id)],
            matroskaWindows: ticket };
        },
        async renewMatroskaWindows(_id, initial) {
          assert.equal(initial, ticket.endpoint);
          return replacement;
        },
        async refreshStream(id) {
          return { ...authorizedStream(id), expiresAtMs: expiry + 60_000, rangeHeaders: renewFields,
            matroskaWindows: replacement };
        },
        async update(id, event) { if (event === 'stop') stopped.push(id); } };
    },
  };
  const hub = createLibraryHub([plugin], '1');
  t.after(() => hub.close());
  const { slotId } = await hub.connectSlot({ pluginId: plugin.manifest.id, deviceId: 'tv', values: {} });
  for (const index of fields.keys()) await assert.rejects(hub.prepare(String(index), 0, [], true, { slotId }), /request/);
  assert.deepEqual(stopped, fields.map((_, index) => String(index)));
  const valid = await hub.prepare('valid', 0, [], true, { slotId });
  assert.deepEqual(valid.rangeHeaders, rangeHeaders);
  await assert.rejects(hub.refreshStream(valid.id, expiry), /request/);
  renewFields = { ...rangeHeaders, sourceTag: 'Changed-Tag' };
  await assert.rejects(hub.refreshStream(valid.id, expiry), /request/);
  renewFields = { ...rangeHeaders, storageOrigin: 'New-Origin-Field' };
  await assert.rejects(hub.refreshStream(valid.id, expiry), /request/);
  renewFields = { ...rangeHeaders, sourceTag: rangeHeaders.sourceTag.toUpperCase() };
  for (const change of [{ windowParameter: 'changed' }, { endpoint: 'https://media.test/windows?%73elect=collision' },
    { endpoint: 'https://other.test/windows' }, { endpoint: 'https://media.test/other' },
    { endpoint: 'http://media.test/windows' }, { expiresAtMs: Date.now() - 1 }]) {
    replacement = { ...ticket, ...change };
    assert.equal(await hub.renewMatroskaWindows(valid.id), undefined);
    await assert.rejects(hub.refreshStream(valid.id, expiry), /request/);
  }
  replacement = { ...ticket, endpoint: 'https://media.test/windows?signature=next', expiresAtMs: expiry + 60_000 };
  assert.deepEqual(await hub.renewMatroskaWindows(valid.id), replacement);
  assert.deepEqual((await hub.refreshStream(valid.id, expiry)).rangeHeaders, renewFields);
  await hub.update(valid.id, 'stop', 0, true);
  const plain = await hub.prepare('plain', 0, [], true, { slotId });
  assert.equal(plain.rangeHeaders, undefined);
  await hub.update(plain.id, 'stop', 0, true);
});

test('whole-stream and window renewals cannot replace a newer authorization in either order', { timeout: 5000 }, async t => {
  const expiry = Date.now() + 120_000;
  const ticket = (n: number) => ({ endpoint: 'https://media.test/windows?revision=' + n,
    expiresAtMs: expiry + n * 10_000, windowParameter: 'extent', tracksParameter: 'select' });
  const stream = (n: number) => ({ ...authorizedStream('film'), rangeHeaders,
    matroskaWindows: ticket(n), expiresAtMs: expiry + n * 10_000 });
  const windowStarted = Promise.withResolvers<void>(), lateWindow = Promise.withResolvers<ReturnType<typeof ticket>>();
  const streamStarted = Promise.withResolvers<void>(), lateStream = Promise.withResolvers<ReturnType<typeof stream>>();
  let renew = () => { windowStarted.resolve(); return lateWindow.promise; };
  let refresh = async () => stream(1);
  const plugin: SourcePlugin = {
    manifest: { id: 'alternate', name: 'Alternate', version: '1', slot: 'source', sourceCapabilities: ['playback'] },
    async connect() {
      return { serverId: 's', serverName: 'Media', userId: 'u', playable: true, async signOut() {}, async update() {},
        async prepare() { return stream(0); },
        async refreshStream() { return refresh(); },
        async renewMatroskaWindows(id, initial) {
          assert.equal(id, 'film');
          assert.equal(initial, ticket(0).endpoint);
          return renew();
        } };
    },
  };
  const hub = createLibraryHub([plugin], '1');
  t.after(() => { lateWindow.resolve(ticket(5)); lateStream.resolve(stream(5)); return hub.close(); });
  const { slotId } = await hub.connectSlot({ pluginId: plugin.manifest.id, deviceId: 'device', values: {} });
  const { id } = await hub.prepare('film', 0, [], true, { slotId });
  const stale = hub.renewMatroskaWindows(id);
  await windowStarted.promise;
  const first = await hub.refreshStream(id, expiry);
  assert.deepEqual(first.matroskaWindows, ticket(1));
  // Even a long-lived response from the previous decoder has lost its authority.
  lateWindow.resolve(ticket(5));
  assert.equal(await stale, undefined);
  renew = async () => ticket(0);
  assert.equal(await hub.renewMatroskaWindows(id), undefined);
  refresh = () => { streamStarted.resolve(); return lateStream.promise; };
  const previous = hub.refreshStream(id, first.expiresAtMs!);
  await streamStarted.promise;
  renew = async () => ticket(3);
  assert.deepEqual(await hub.renewMatroskaWindows(id), ticket(3));
  lateStream.resolve(stream(5));
  await assert.rejects(previous, /request/);
  // A retry can extend the main lease but cannot roll back just the ticket.
  refresh = async () => stream(2);
  await assert.rejects(hub.refreshStream(id, first.expiresAtMs!), /request/);
  const reading = Promise.withResolvers<void>(), complete = Promise.withResolvers<void>();
  refresh = async () => { reading.resolve(); await complete.promise; return stream(4); };
  const retry = hub.refreshStream(id, first.expiresAtMs!);
  await reading.promise;
  try { assert.deepEqual(await hub.renewMatroskaWindows(id), ticket(3)); }
  finally { complete.resolve(); }
  assert.deepEqual((await retry).matroskaWindows, ticket(4));
  renew = async () => ticket(4);
  assert.deepEqual(await hub.renewMatroskaWindows(id), ticket(4));
  const checked = Promise.withResolvers<void>(), finish = Promise.withResolvers<void>();
  renew = async () => { checked.resolve(); await finish.promise; return ticket(6); };
  const beyondLease = hub.renewMatroskaWindows(id);
  await checked.promise;
  const clock = t.mock.method(Date, 'now', () => expiry + 40_000);
  finish.resolve();
  try { assert.equal(await beyondLease, undefined); }
  finally { clock.mock.restore(); }
  await hub.update(id, 'stop', 0, true);
  assert.equal(await hub.renewMatroskaWindows(id), undefined);
});

test('withdrawing proxy consent retires pending selections and both renewal methods on just that account', {
  timeout: 5000,
}, async t => {
  const expiry = Date.now() + 120_000;
  const ticket = { endpoint: 'https://edge.test/video', expiresAtMs: expiry, windowParameter: 'extent', tracksParameter: 'select' };
  const started = Promise.withResolvers<void>(), saved = Promise.withResolvers<void>();
  const prepare = Promise.withResolvers<void>(), renew = Promise.withResolvers<void>(), refresh = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let originalOnly = false;
  const plugin: SourcePlugin = {
    manifest: { id: 'alternate', name: 'Alternate', version: '1', slot: 'source',
      sourceCapabilities: ['playback', 'externalMatroskaProxy'] },
    async connect({ username }) {
      return { serverId: 's', serverName: 'Media', userId: String(username), accountKind: 'user', playable: true,
        async signOut() {}, async update() {},
        async prepare(id) {
          if (id === 'opening') { prepare.resolve(); await release.promise; }
          return { ...authorizedStream(id), expiresAtMs: expiry, rangeHeaders, matroskaWindows: ticket };
        },
        async matroskaProxyBase(value) {
          if (value === undefined) return 'https://edge.test/';
          if (value === 'https://failed.test/') throw Error('unavailable');
          if (value !== null) return value;
          started.resolve(); await saved.promise; return null;
        },
        async renewMatroskaWindows() {
          if (username === 'first') { renew.resolve(); await release.promise; }
          return ticket;
        },
        async refreshStream(id) {
          refresh.resolve(); await release.promise;
          return { ...authorizedStream(id), expiresAtMs: expiry + 60_000, rangeHeaders,
            ...!originalOnly && { matroskaWindows: ticket } };
        } };
    },
  };
  const hub = createLibraryHub([plugin], '1');
  t.after(() => { saved.resolve(); release.resolve(); return hub.close(); });
  const connect = (username: string) => hub.connectSlot({ pluginId: plugin.manifest.id, deviceId: 'device', values: { username } });
  const first = await connect('first'), other = await connect('other');
  const open = (id: string, slotId = first.slotId) => hub.prepare(id, 0, [], true, { slotId });
  const one = await open('film'), two = await open('film', other.slotId);
  assert.equal(await hub.matroskaProxyBase(first.slotId), 'https://edge.test/');
  const pending = open('opening'), window = hub.renewMatroskaWindows(one.id), full = hub.refreshStream(one.id, expiry);
  await Promise.all([prepare.promise, renew.promise, refresh.promise]);
  const revoke = hub.matroskaProxyBase(first.slotId, null);
  await started.promise;
  assert.deepEqual(await hub.renewMatroskaWindows(two.id), ticket);
  assert.equal((await open('during')).matroskaWindows, undefined);
  saved.resolve();
  await revoke;
  release.resolve();
  await assert.rejects(full, /request/);
  assert.equal(await window, undefined);
  const late = await pending;
  assert.equal(late.matroskaWindows, undefined);
  assert.equal(late.url, authorizedStream('opening').url);
  assert.equal(await hub.renewMatroskaWindows(one.id), undefined);
  assert.equal((await open('after')).matroskaWindows, undefined);
  await assert.rejects(hub.matroskaProxyBase(first.slotId, 'https://failed.test/'), /unavailable/);
  assert.equal((await open('failed')).matroskaWindows, undefined);
  await hub.matroskaProxyBase(first.slotId, 'https://edge.test/');
  assert.deepEqual((await open('new')).matroskaWindows, ticket);
  assert.equal(await hub.renewMatroskaWindows(one.id), undefined);
  await assert.rejects(hub.refreshStream(one.id, expiry), /request/);
  originalOnly = true;
  const direct = await hub.refreshStream(one.id, expiry);
  assert.equal(direct.matroskaWindows, undefined);
  assert.equal(direct.url, authorizedStream('film').url);
});

test('lease, font and window reads cannot return private URLs after another window removes the account', async t => {
  const mediaStore = new ClientMediaStore(await libraryDatabase(t));
  const lease = Promise.withResolvers<void>(), windows = Promise.withResolvers<void>(), finish = Promise.withResolvers<void>();
  const fonts = Promise.withResolvers<void>();
  const expiry = Date.now() + 120_000;
  const descriptor = { endpoint: 'https://media.test/windows', expiresAtMs: expiry, windowParameter: 'bytes', tracksParameter: 'tracks' };
  let requests = 0;
  const plugin: SourcePlugin = {
    manifest: { id: 'media', name: 'Media', version: '1', slot: 'source', sourceCapabilities: ['playback'] },
    async connect() {
      return { serverId: 's', serverName: 'Media', address: 'https://media.test', userId: 'u', playable: true, async signOut() {}, async update() {},
        async prepare(id) { return { ...authorizedStream(id), expiresAtMs: expiry, rangeHeaders, matroskaWindows: descriptor }; },
        async subtitleFonts() {
          requests++; fonts.resolve(); await finish.promise;
          return [{ url: 'https://media.test/font?grant=old', attachment: true }];
        },
        async refreshStream(id) {
          requests++; lease.resolve(); await finish.promise;
          return { ...authorizedStream(id), expiresAtMs: expiry + 60_000, url: 'https://media.test/new-token' };
        },
        async renewMatroskaWindows() {
          requests++; windows.resolve(); await finish.promise;
          return { ...descriptor, expiresAtMs: expiry + 60_000, endpoint: 'https://media.test/new-ticket' };
        } };
    },
  };
  const hub = createLibraryHub([plugin], '1', { mediaStore });
  t.after(() => { finish.resolve(); return hub.close(); });
  const { slotId } = await hub.connectSlot({ pluginId: plugin.manifest.id, deviceId: 'tv', values: { address: 'https://media.test' } });
  const { id } = await hub.prepare('film', 7, [], true, { slotId });
  const renew = () => [assert.rejects(hub.refreshStream(id, expiry), /forbidden/),
    assert.rejects(hub.subtitleFonts(id), /forbidden/),
    assert.rejects(hub.renewMatroskaWindows(id), /forbidden/)];
  const pending = renew();
  await Promise.race([Promise.all([lease.promise, windows.promise, fonts.promise]), ...pending]);
  await mediaStore.deleteConnectionSlot(slotId);
  finish.resolve();
  await Promise.all(pending);
  await Promise.all(renew());
  assert.equal(requests, 3);
});

test('catalog cursors, late home pages and detail URLs are bound to one profile grant', async t => {
  const mediaStore = new ClientMediaStore(await libraryDatabase(t));
  let blocked = false, started = 0, calls = 0;
  const entered = Promise.withResolvers<void>(), finish = Promise.withResolvers<void>();
  async function gate() {
    calls++;
    if (!blocked) return;
    if (++started === 3) entered.resolve();
    await finish.promise;
  }
  const plugin: SourcePlugin = {
    manifest: { id: 'cinema', name: 'Movies', version: '1', slot: 'source',
      sourceCapabilities: ['catalog', 'playback', 'profileLock'] },
    async connect({ label }) {
      const film = { id: '1', title: String(label), overview: '', year: 2011, position: 0, duration: 90,
        posterUrl: 'https://movie.test/' + String(label) + '/signed.jpg', providerIds: { tmdb: '1' } };
      return { serverId: 's', serverName: 'Media', userId: 'u', accountKind: 'user', playable: true,
        async signOut() {}, async profileLockEnabled() { return false; }, async setProfileLock() {},
        async verifyProfilePin(pin) { return pin === '7412' ? 'accepted' : 'rejected'; },
        async fetchPage() {
          await gate();
          return { entries: [{ ...film, kind: 'movie', playable: true }], next: null };
        },
        async browseMovies(_, offset) {
          await gate();
          if (offset) return { entries: [{ ...film, id: '2', title: 'Late', providerIds: { tmdb: '2' } }], next: null };
          return { entries: [film], next: 1 };
        },
        async details() {
          await gate();
          return { ...film, type: 'movie', chapters: [], versionId: '1', versions: [] };
        } };
    },
  };
  const hub = createLibraryHub([plugin], '1', { mediaStore });
  t.after(() => { finish.resolve(); return hub.close(); });
  const signIn = (label: string, reauthenticateSlotId?: string) =>
    hub.connectSlot({ pluginId: plugin.manifest.id, deviceId: 'tv', values: { label }, reauthenticateSlotId });
  const { slotId } = await signIn('first');
  const first = await hub.browseMerged('movie');
  assert.ok(first.cursor);
  assert.equal(first.entries[0]?.title, 'first');
  await signIn('replacement', slotId);
  const fresh = await hub.browseMerged('movie', '', { cursor: structuredClone(first.cursor) });
  assert.ok(fresh.cursor);
  assert.deepEqual(fresh.entries.map(item => item.title), ['replacement']);
  assert.doesNotMatch(JSON.stringify(fresh), /first\/signed/);
  assert.equal(await hub.setProfileLock(slotId, '7412'), 'accepted');

  blocked = true;
  const pending = [
    assert.rejects(hub.browseMerged('movie', '', { cursor: fresh.cursor }), /unavailable/),
    assert.rejects(hub.fetchPage(slotId, 'r', 'resume', 0), /forbidden/),
    assert.rejects(hub.details('1', undefined, slotId), /forbidden/),
  ];
  await Promise.race([entered.promise, ...pending]);
  await hub.lockProfiles();
  assert.equal(await hub.unlockProfile(slotId, '7412'), 'accepted');
  finish.resolve();
  await Promise.all(pending);
  assert.deepEqual((await mediaStore.listCachedMedia('movie')).map(item => item.title), ['replacement']);
  blocked = false;
  const list = t.mock.method(mediaStore, 'listConnectionSlots');
  const pages = await Promise.all(['resume', 'movies', 'recent'].map(row => hub.fetchPage(slotId, 'r', row, 0)));
  assert.equal(list.mock.callCount(), 2, 'one snapshot before dispatch and a new one before publishing the three rows');
  assert.ok(pages.every(page => page.entries[0]?.title === 'replacement'));
  list.mock.restore();
  await mediaStore.setPluginEnabled(plugin.manifest.id, false);
  const before = calls;
  await assert.rejects(hub.fetchPage(slotId, 'r', 'resume', 0), /forbidden/);
  await assert.rejects(hub.browseMerged('movie', '', { cursor: fresh.cursor }), /unavailable/);
  await assert.rejects(hub.details('1', undefined, slotId), /forbidden/);
  assert.equal(calls, before);
});

test('a late catalog page cannot write through a disabled, revoked or renewed account in another window', async t => {
  const db = await libraryDatabase(t);
  const mediaStore = new ClientMediaStore(db), other = new ClientMediaStore(db);
  let change: () => Promise<void>;
  const plugin: SourcePlugin = {
    manifest: { id: 'cinema', name: 'Movies', version: '1', slot: 'source', sourceCapabilities: ['catalog', 'playback'] },
    async connect() {
      return { serverId: 's', serverName: 'Media', userId: 'u', playable: true, async signOut() {},
        async browseMovies() {
          await change();
          return { entries: [{ id: 'late', title: 'Private', providerIds: { tmdb: '1' },
            overview: '', position: 0, duration: 90 }], next: null };
        } };
    },
  };
  const hub = createLibraryHub([plugin], '1', { mediaStore });
  t.after(() => hub.close());
  const slot = await hub.connectSlot({ pluginId: plugin.manifest.id, deviceId: 'tv', values: {} });
  const rejectLatePage = async (update: typeof change) => {
    change = update;
    await assert.rejects(hub.browseMerged('movie'), /unavailable/);
    assert.deepEqual(await other.listCachedMedia('movie'), []);
  };
  await rejectLatePage(() => other.setPluginEnabled(slot.pluginId, false));
  await other.setPluginEnabled(slot.pluginId, true);
  await rejectLatePage(async () => {
    assert.ok(await other.confirmConnection({ ...slot, capabilities: ['catalog'] }, true));
  });
  assert.ok(await other.confirmConnection(slot, true));
  await rejectLatePage(async () => {
    assert.ok(await other.confirmConnection(slot, { ...slot, credentials: { token: 'new' } }));
  });
});

test('discovery lookups and merged cursors keep the catalog and playback grant they started with', async t => {
  const mediaStore = new ClientMediaStore(await libraryDatabase(t));
  let scope = 'home', allowed = true, change = '';
  const reads: number[] = [];
  const plugin: SourcePlugin = {
    manifest: { id: 'cinema', name: 'Movies', version: '1', slot: 'source', sourceCapabilities: ['catalog', 'playback'] },
    async connect() {
      return { serverId: 's', serverName: 'Media', userId: 'u', playable: true, async signOut() {},
        get catalogScope() { return scope; }, get playbackAllowed() { return allowed; },
        async browseMovies(_, offset) {
          reads.push(offset);
          const film = { id: String(offset), title: scope, providerIds: { tmdb: '1' }, overview: '', position: 0, duration: 90 };
          if (offset && change === 'scope') scope = 'family';
          if (offset && change === 'playback') allowed = false;
          return { entries: [film], next: offset ? null : 1 };
        } };
    },
  };
  const hub = createLibraryHub([plugin], '1', { mediaStore });
  t.after(() => hub.close());
  await hub.connectSlot({ pluginId: plugin.manifest.id, deviceId: 'tv', values: {} });
  const lookup = () => hub.resolvePlayableSources({ domain: 'movie', title: 'Home', providerIds: { tmdb: '1' } });
  for (change of ['scope', 'playback']) {
    await assert.rejects(lookup(), /unavailable/);
    assert.deepEqual(await mediaStore.listCachedMedia('movie'), []);
    assert.deepEqual(reads.splice(0), [0, 1]);
  }
  change = '';
  allowed = true;
  assert.deepEqual((await lookup()).map(row => row.catalogScope), ['family', 'family']);
  const first = await hub.browseMerged('movie');
  assert.ok(first.cursor);
  scope = 'guest';
  const next = await hub.browseMerged('movie', '', { cursor: first.cursor });
  assert.deepEqual(next.entries.map(row => row.title), ['guest']);
  assert.deepEqual(reads, [0, 1, 0, 0]);
});

test('photo albums need a declared browser while individual catalog photos resolve independently', async t => {
  const still = { kind: 'photo' as const, id: 'sun', title: 'The sun', imageUrl: 'https://gallery.test/photo' };
  const album = { kind: 'album' as const, id: 'sky', title: 'Sky' };
  const requests: (string | undefined)[] = [];
  const gallery: SourcePlugin = {
    manifest: { id: 'gallery', name: 'Gallery', version: '1', slot: 'source', sourceCapabilities: ['catalog', 'photos'] },
    async connect({ username }) {
      return { serverId: String(username), serverName: 'Gallery', accountKind: 'anonymous', playable: true,
        playbackAllowed: false, async signOut() {},
        photo: username === 'albums' ? undefined : async () => still,
        browsePhotos: username === 'single' ? undefined : async (_search, _offset, albumId) => {
          requests.push(albumId);
          return { entries: [albumId ? still : album], next: null };
        } };
    },
  };
  const catalog: SourcePlugin = { ...gallery, manifest: { ...gallery.manifest, id: 'catalog', sourceCapabilities: ['catalog'] } };
  const hub = createLibraryHub([gallery, catalog], '1');
  t.after(() => hub.close());
  const connect = (username: string, pluginId = 'gallery') => hub.connectSlot({ pluginId, deviceId: 'device', values: { username } });
  const albums = await connect('albums');
  assert.ok(albums.capabilities.includes('photos'));
  assert.deepEqual(await hub.browsePhotos('', 0, albums.slotId), { entries: [album], next: null });
  assert.deepEqual(await hub.browsePhotos('', 0, albums.slotId, album.id), { entries: [still], next: null });
  await assert.rejects(hub.photo(albums.slotId, still.id), /unsupported/);
  for (const slot of [await connect('single'), await connect('unlisted', 'catalog')]) {
    assert.equal(slot.capabilities.includes('photos'), false);
    assert.deepEqual(await hub.photo(slot.slotId, still.id), still);
    await assert.rejects(hub.browsePhotos('', 0, slot.slotId), /unsupported/);
  }
  assert.deepEqual(requests, [undefined, album.id]);
});

test('a late photo or album cannot publish private URLs after a profile lock or removal', async t => {
  const mediaStore = new ClientMediaStore(await libraryDatabase(t));
  const page = Promise.withResolvers<void>(), detail = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  const still = { kind: 'photo' as const, id: 'sun', title: 'The sun', imageUrl: 'https://gallery.test/photo' };
  let requests = 0;
  const plugin: SourcePlugin = {
    manifest: {
      id: 'personal-gallery', name: 'Gallery', version: '1', slot: 'source',
      sourceCapabilities: ['playback', 'photos', 'profileLock'],
      uiSchema: { version: 1, sections: [{ id: 'login', title: 'Login', fields: [
        { id: 'password', kind: 'secret', label: 'Password', autocomplete: 'current-password' },
      ] }] },
    },
    async connect(values, { storage }) {
      await storage.set('token', String(values.password));
      return {
        serverId: 's1', serverName: 'Server', userId: 'u1', accountKind: 'user', playable: true,
        async profileLockEnabled() { return await storage.get('lock') === 'on'; },
        async setProfileLock(enabled) { await storage.set('lock', enabled ? 'on' : 'off'); },
        async verifyProfilePin(pin) { return pin === '7412' ? 'accepted' : 'rejected'; },
        async photo() { requests++; detail.resolve(); await release.promise; return still; },
        async browsePhotos() { requests++; page.resolve(); await release.promise; return { entries: [still], next: null }; },
        async signOut() {},
      };
    },
  };
  const hub = createLibraryHub([plugin], '1', { mediaStore });
  t.after(() => hub.close());
  const { slotId } = await hub.connectSlot({ pluginId: plugin.manifest.id, deviceId: 'tv', values: { password: 'secret' } });
  assert.equal(await hub.setProfileLock(slotId, '7412'), 'accepted');
  const album = hub.browsePhotos('', 0, slotId), image = hub.photo(slotId, still.id);
  await Promise.race([Promise.all([page.promise, detail.promise]), album, image]);
  await hub.lockProfiles();
  assert.equal(await hub.unlockProfile(slotId, '7412'), 'accepted');
  release.resolve();
  await Promise.all([assert.rejects(album, /forbidden/), assert.rejects(image, /forbidden/)]);
  assert.deepEqual(await hub.photo(slotId, still.id), still);
  await assert.rejects(hub.photo(slotId, 'moon'), /response/);
  await mediaStore.deleteConnectionSlot(slotId);
  await assert.rejects(hub.photo(slotId, still.id), /forbidden/);
  await assert.rejects(hub.browsePhotos('', 0, slotId), /forbidden/);
  assert.equal(requests, 4);
});

test('a reader cannot outlive a lock, credential replacement, or external account removal', async t => {
  const mediaStore = new ClientMediaStore(await libraryDatabase(t));
  const opening = Promise.withResolvers<AbortSignal>(), reporting = Promise.withResolvers<AbortSignal>();
  const opened = Promise.withResolvers<void>(), failed = Promise.withResolvers<void>();
  let writes = 0, requests = 0;
  const plugin: SourcePlugin = {
    manifest: {
      id: 'personal-books', name: 'Books', version: '1', slot: 'source',
      sourceCapabilities: ['playback', 'reader', 'profileLock'],
      uiSchema: { version: 1, sections: [{ id: 'login', title: 'Login', fields: [
        { id: 'password', kind: 'secret', label: 'Password', autocomplete: 'current-password' },
      ] }] },
    },
    async connect(values, { storage }) {
      await storage.set('token', String(values.password));
      return {
        serverId: 's1', serverName: 'Server', userId: 'u1', accountKind: 'user', playable: true,
        async profileLockEnabled() { return await storage.get('lock') === 'on'; },
        async setProfileLock(enabled) { await storage.set('lock', enabled ? 'on' : 'off'); },
        async verifyProfilePin(pin) { return pin === '7412' ? 'accepted' : 'rejected'; },
        async bookManifest(id, signal) {
          if (!requests++) { opening.resolve(signal!); await opened.promise; }
          return { id, title: 'The sea', format: 'pdf', url: 'https://reader.test/1' };
        },
        async reportBookProgress(_id, _position, signal) {
          writes++;
          reporting.resolve(signal!);
          await failed.promise;
          throw new Error('offline');
        },
        async signOut() {},
      };
    },
  };
  const hub = createLibraryHub([plugin], '1', { mediaStore });
  t.after(() => hub.close());
  const input = { pluginId: plugin.manifest.id, deviceId: 'tv', values: { password: 'secret' } };
  const { slotId } = await hub.connectSlot(input);
  assert.equal(await hub.setProfileLock(slotId, '7412'), 'accepted');
  const first = hub.bookManifest('1', slotId);
  const load = await Promise.race([opening.promise, first.then(() => assert.fail('Unexpected open'))]);
  await hub.lockProfiles();
  assert.ok(load.aborted);
  assert.equal(await hub.unlockProfile(slotId, '7412'), 'accepted');
  opened.resolve();
  await assert.rejects(first, /forbidden/);
  const book = await hub.bookManifest('1', slotId);
  const write = hub.reportBookProgress('1', { page: 6 }, slotId, book.readingId);
  const sending = await Promise.race([reporting.promise, write.then(() => assert.fail('Unexpected save'))]);
  await hub.lockProfiles();
  assert.ok(sending.aborted && book.signal.aborted);
  assert.equal(await hub.unlockProfile(slotId, '7412'), 'accepted');
  failed.resolve();
  await assert.rejects(write, /forbidden/);
  const resumed = await hub.bookManifest('1', slotId);
  assert.equal(resumed.pendingSync, undefined);
  await assert.rejects(hub.reportBookProgress('1', { page: 0 }, slotId, book.readingId), /forbidden/);
  await hub.connectSlot({ ...input, reauthenticateSlotId: slotId });
  assert.ok(resumed.signal.aborted);
  const replacement = await hub.bookManifest('1', slotId);
  await assert.rejects(hub.setReadingDirection('1', 'rtl', slotId, resumed.readingId), /forbidden/);
  assert.equal(replacement.signal.aborted, false);
  await mediaStore.deleteConnectionSlot(slotId);
  await assert.rejects(hub.reportBookProgress('1', { page: 9 }, slotId, replacement.readingId), /forbidden/);
  assert.ok(replacement.signal.aborted);
  await assert.rejects(hub.bookManifest('1', slotId), /forbidden/);
  assert.deepEqual([requests, writes], [4, 1]);
});

test('a PIN lock withdraws a receiver and revokes discovery and queue writes even across unlock', async t => {
  const sources = (await discoverPluginsFromDisk()).filter(source => source.manifest.id === 'source-emby');
  const mediaStore = new ClientMediaStore(await libraryDatabase(t));
  const user = '1'.repeat(32);
  const items = ['482', '679'].map((Id, index) => ({ Id, Name: 'Film ' + index, PlaylistItemId: 'entry-' + index }));
  const remote = { Id: 'receiver', UserId: user, ServerId: 'server', DeviceId: 'remote', DeviceName: 'Cinema',
    PlayableMediaTypes: ['Video', 'Audio'], SupportedCommands: ['SetCurrentPlaylistItem'], SupportsRemoteControl: true,
    PlaylistIndex: 0, PlaylistLength: items.length, NowPlayingItem: items[0], PlayState: { IsPaused: true } };
  const discovery = Promise.withResolvers<AbortSignal>(), reviewing = Promise.withResolvers<AbortSignal>();
  const finish = Promise.withResolvers<void>(), writes: string[] = [], announcements: boolean[] = [];
  let pause = false, reads = 0;
  const hub = createLibraryHub(sources, '1', { mediaStore, fetchSource: () => async (input, init) => {
    const path = new URL(String(input)).pathname;
    if (path.endsWith('/Users/AuthenticateByName')) return Response.json({ AccessToken: 'session', ServerId: 'server',
      User: { Id: user, Name: 'Rae' } });
    if (path.endsWith('/System/Info/Public')) return Response.json({ Id: 'server', Version: '4.9.1.0' });
    if (path.endsWith('/Users/' + user)) return Response.json({ Id: user, ServerId: 'server', HasConfiguredPassword: true,
      Configuration: { ProfilePin: '3957' }, Policy: {} });
    if (path.endsWith('/Sessions/Capabilities/Full')) {
      announcements.push(JSON.parse(String(init?.body)).SupportsMediaControl);
      return new Response(null, { status: 204 });
    }
    if (init?.method === 'POST') {
      writes.push(path);
      return new Response(null, { status: 204 });
    }
    const queue = path.endsWith('/Sessions/PlayQueue');
    if (!queue && !path.endsWith('/Sessions')) throw Error('Unexpected request ' + path);
    reads++;
    if (pause) {
      assert.ok(init?.signal);
      (queue ? reviewing : discovery).resolve(init.signal);
      await finish.promise;
    }
    return Response.json(queue ? { Items: items, TotalRecordCount: items.length } : [remote]);
  } });
  t.after(() => { finish.resolve(); return hub.close(); });
  const { slotId } = await hub.connectSlot({ pluginId: 'source-emby', deviceId: 'tv', values: {
    address: 'https://movie.test/mount', username: 'Rae', password: 'password',
  } });
  assert.equal(await hub.setProfileLock(slotId, '3957'), 'accepted');
  await hub.setPlaybackReceiver(slotId, true);
  const device = (await hub.playbackDevices(slotId))[0]!;
  const review = await hub.readDeviceQueue(device);
  const item = { id: '482', slotId, media: 'audio' as const };
  pause = true;
  const edit = hub.editDeviceQueue(review, { type: 'select-entry', queueId: review.entries[1]!.queueId });
  const checking = await Promise.race([reviewing.promise, edit.then(() => assert.fail('Unexpected queue change'))]);
  const cast = hub.playOnDevice(device, item, 0);
  const searching = await Promise.race([discovery.promise, cast.then(() => assert.fail('Unexpected playback'))]);
  await hub.lockProfiles();
  assert.ok(searching.aborted && checking.aborted);
  assert.deepEqual(announcements, [true, false]);
  assert.equal(await hub.unlockProfile(slotId, '3957'), 'accepted');
  pause = false;
  finish.resolve();
  await Promise.all([assert.rejects(edit, /forbidden|aborted|configuration-changed/), assert.rejects(cast, /forbidden|aborted/)]);
  assert.deepEqual(writes, []);
  await hub.playOnDevice(device, item, 0);
  assert.equal(writes.length, 1);
  const before = reads;
  await mediaStore.deleteConnectionSlot(slotId);
  const target = { ...device, revision: device.playing!.revision! };
  await assert.rejects(hub.enqueueOnDevice(target, item, 'last'), /forbidden/);
  await assert.rejects(hub.playOnDevice(target, item, 0), /forbidden/);
  await assert.rejects(hub.controlDevice(target, { type: 'stop' }), /forbidden/);
  await assert.rejects(hub.setPlaybackReceiver(slotId, true), /forbidden/);
  await assert.rejects(hub.decodeDeviceCommand(slotId, {}), /forbidden/);
  assert.deepEqual([reads, writes.length, announcements.length], [before, 1, 2]);
});

for (const mutation of ['layout', 'account', 'display', 'library scan'] as const) {
  test('a PIN lock revokes a pending ' + mutation + ' operation across a fresh unlock', async t => {
    const sources = (await discoverPluginsFromDisk()).filter(source => source.manifest.id === 'source-emby');
    const mediaStore = new ClientMediaStore(await libraryDatabase(t));
    const user = '1'.repeat(32), config = { ProfilePin: '3957', EnableNextEpisodeAutoPlay: false };
    const prefs = { skipBackLength: '10000' };
    const sections = ['a', 'b'].map(Id => ({ Id, SectionType: 'items', CustomName: Id }));
    const entered = Promise.withResolvers<AbortSignal>(), finish = Promise.withResolvers<void>();
    const writes: string[] = [];
    let pause = false;
    const hub = createLibraryHub(sources, '1', { mediaStore, fetchSource: () => async (input, init) => {
      const url = new URL(String(input)), path = url.pathname;
      if (path.endsWith('/Users/AuthenticateByName')) return Response.json({ AccessToken: 'session', ServerId: 'server',
        User: { Id: user, Name: 'Rae' } });
      if (path.endsWith('/System/Info/Public')) return Response.json({ Id: 'server', Version: '4.10.1.0' });
      if (init?.method === 'POST') {
        writes.push(path);
        if (path.endsWith('/HomeSections/Move')) sections.reverse();
        else if (path.endsWith('/Configuration')) Object.assign(config, JSON.parse(String(init.body)));
        else if (path.endsWith('/Partial')) Object.assign(prefs, JSON.parse(String(init.body)));
        else if (mutation === 'library scan') assert.ok(path.endsWith('/Items/482/Refresh'));
        else throw new Error('Unexpected write ' + path);
        return new Response(null, { status: 204 });
      }
      if (pause && (mutation === 'layout' ? url.searchParams.get('isEditMode') === 'true'
        : mutation === 'library scan' ? path.endsWith('/Views')
        : mutation === 'account' ? path.endsWith('/Users/' + user) : path.endsWith('/usersettings/' + user))) {
        pause = false;
        assert.ok(init?.signal);
        entered.resolve(init.signal);
        await finish.promise;
      }
      if (path.endsWith('/Users/' + user)) return Response.json({ Id: user, ServerId: 'server', HasConfiguredPassword: true,
        Configuration: config, Policy: { IsAdministrator: mutation === 'library scan' } });
      if (path.endsWith('/Views')) return Response.json({ Items: mutation === 'library scan'
        ? [{ Id: '482', Name: 'Films', CollectionType: 'movies' }] : [] });
      if (path.endsWith('/usersettings/' + user)) return Response.json(prefs);
      if (path.endsWith('/HomeSections')) return Response.json(sections);
      if (path.endsWith('/Localization/Cultures')) return Response.json([
        { DisplayName: 'English', ThreeLetterISOLanguageName: 'eng', TwoLetterISOLanguageName: 'en' },
      ]);
      throw new Error('Unexpected request ' + path);
    } });
    t.after(() => hub.close());
    const { slotId } = await hub.connectSlot({ pluginId: 'source-emby', deviceId: 'tv', values: {
      address: 'https://movie.test/mount', username: 'Rae', password: 'password',
    } });
    assert.equal(await hub.setProfileLock(slotId, '3957'), 'accepted');
    const open = async () => {
      const { revision } = await hub.presentation(slotId, { television: false });
      if (mutation !== 'library scan') await hub.homeEditor(slotId, revision);
      return revision;
    };
    const save = (revision: string) => mutation === 'layout'
      ? hub.editHome(slotId, revision, { action: 'move', id: 'a', index: 1 })
      : mutation === 'library scan' ? hub.refreshItem(slotId, revision, '482', { mode: 'scan' })
      : hub.updatePresentation(slotId, revision, { settings: mutation === 'account' ? { autoplayNext: true } : { skipBackSeconds: 15 } });
    const token = await open();
    pause = true;
    const edit = save(token);
    const preflight = await Promise.race([entered.promise, edit.then(() => assert.fail('Unexpected commit'))]);
    assert.ok(!preflight.aborted);
    await assert.rejects(hub.updatePresentation(slotId, token, { settings: { autoplayNext: true } }), /configuration-changed/);
    await hub.lockProfiles();
    assert.ok(preflight.aborted);
    assert.equal(await hub.unlockProfile(slotId, '3957'), 'accepted');
    finish.resolve();
    await assert.rejects(edit, /forbidden|aborted|configuration-changed/);
    assert.deepEqual(writes, []);
    const saved = await save(await open());
    assert.equal(writes.length, 1);
    if (mutation === 'library scan') {
      assert.equal(saved, undefined);
      return;
    }
    assert.ok(saved);
    if (mutation === 'account') assert.equal(saved.settings.autoplayNext, true);
    if (mutation === 'display') assert.equal(saved.settings.skipBackSeconds, 15);
    if (mutation === 'layout') assert.deepEqual((await hub.homeEditor(slotId, saved.revision)).blocks.map(row => row.id), ['b', 'a']);
  });
}

test('a PIN lock revokes a collection edit during preflight even if the same account has already unlocked', async t => {
  const sources = (await discoverPluginsFromDisk()).filter(source => source.manifest.id === 'source-emby');
  const mediaStore = new ClientMediaStore(await libraryDatabase(t));
  const user = '1'.repeat(32), movie = { Id: '482', Type: 'Movie', Name: 'City' };
  const entered = Promise.withResolvers<void>(), finish = Promise.withResolvers<void>();
  const writes: string[] = [];
  let preflight: AbortSignal | undefined;
  const hub = createLibraryHub(sources, '1', { mediaStore, fetchSource: () => async (input, init) => {
    const url = new URL(String(input)), path = url.pathname;
    if (path.endsWith('/Users/AuthenticateByName')) return Response.json({ AccessToken: 'session', ServerId: 'server',
      User: { Id: user, Name: 'Rae' } });
    if (path.endsWith('/System/Info/Public')) return Response.json({ Id: 'server', Version: '4.8.1.0' });
    if (path.endsWith('/Users/' + user)) return Response.json({ Id: user, ServerId: 'server', HasConfiguredPassword: true,
      Configuration: { ProfilePin: '3957' }, Policy: { IsAdministrator: true } });
    if (path.endsWith('/Users/' + user + '/Views')) return Response.json({ Items: [] });
    if (path.endsWith('/DisplayPreferences/usersettings')) return Response.json({ CustomPrefs: {} });
    if (path.endsWith('/Users/' + user + '/Items/811')) return Response.json({ Id: '811', Name: 'Films', Type: 'BoxSet', CanDelete: true });
    if (path.endsWith('/Items/811/DeleteInfo')) return Response.json({ Paths: [] });
    if (path.endsWith('/Users/' + user + '/Items/812')) return Response.json({ Id: '812', Name: 'Films', Type: 'Playlist', CanEditItems: true });
    if (path.endsWith('/Playlists/812/AddToPlaylistInfo')) return Response.json({ ContainsDuplicates: true, ItemCount: 1 });
    if (path.endsWith('/Users/' + user + '/Items') && url.searchParams.get('ParentId') === '812')
      return Response.json({ Items: [movie], TotalRecordCount: 1 });
    if (path.endsWith('/Users/' + user + '/Items')) {
      assert.equal(url.searchParams.get('Ids'), movie.Id);
      preflight = init?.signal ?? undefined;
      entered.resolve();
      // This transport ignores cancellation to exercise the provider's final check.
      await finish.promise;
      return Response.json({ Items: [movie] });
    }
    if (path.endsWith('/Collections')) {
      writes.push(url.searchParams.get('Name')!);
      return Response.json({ Id: '811' });
    }
    throw new Error('Unexpected request ' + path);
  } });
  t.after(() => hub.close());
  const { slotId } = await hub.connectSlot({ pluginId: 'source-emby', deviceId: 'tv', values: {
    address: 'https://movie.test/mount', username: 'Rae', password: 'password',
  } });
  assert.equal(await hub.setProfileLock(slotId, '3957'), 'accepted');
  const { revision } = await hub.presentation(slotId, { television: false });
  const review = await hub.reviewListDeletion(slotId, revision, { id: '811', title: 'Films', kind: 'collection' });
  await hub.lockProfiles();
  assert.equal(await hub.unlockProfile(slotId, '3957'), 'accepted');
  await assert.rejects(hub.deleteMediaList(slotId, revision, review), /configuration-changed/);
  const afterLock = await hub.presentation(slotId, { television: false });
  const target = { id: '812', itemIds: [movie.Id], title: 'Films' };
  const duplicate = await hub.reviewPlaylistAddition(slotId, afterLock.revision, target);
  assert.ok(duplicate?.containsDuplicates);
  await hub.lockProfiles();
  assert.equal(await hub.unlockProfile(slotId, '3957'), 'accepted');
  await assert.rejects(hub.editPlaylist(slotId, afterLock.revision, { type: 'add', id: target.id, itemIds: target.itemIds,
    decision: { review: duplicate.review, duplicates: 'keep' } }), /configuration-changed/);
  const change = { type: 'create' as const, itemIds: [movie.Id], name: 'Old' };
  const unlocked = await hub.presentation(slotId, { television: false });
  assert.notEqual(unlocked.revision, revision);
  await assert.rejects(hub.editCollection(slotId, revision, change), /configuration-changed/);
  const edit = hub.editCollection(slotId, unlocked.revision, change);
  await Promise.race([entered.promise, edit]);
  assert.ok(preflight && !preflight.aborted);
  await assert.rejects(hub.editPlaylist(slotId, unlocked.revision, change), /configuration-changed/);
  await hub.lockProfiles();
  assert.ok(preflight.aborted);
  assert.equal(await hub.unlockProfile(slotId, '3957'), 'accepted');
  finish.resolve();
  await assert.rejects(edit, /forbidden|aborted|configuration-changed/);
  assert.deepEqual(writes, []);
  const next = await hub.presentation(slotId, { television: true });
  assert.notEqual(next.revision, unlocked.revision);
  await assert.rejects(hub.editCollection(slotId, unlocked.revision, change), /configuration-changed/);
  assert.deepEqual(await hub.editCollection(slotId, next.revision, { ...change, name: 'Fresh' }), { id: '811' });
  assert.deepEqual(writes, ['Fresh']);
  await mediaStore.deleteConnectionSlot(slotId);
  await assert.rejects(hub.editCollection(slotId, next.revision, change), /forbidden/);
  assert.deepEqual(writes, ['Fresh']);
});

test('a profile PIN protects only its signed-in account across restores, switches and password recovery', async t => {
  const sources = (await discoverPluginsFromDisk()).filter(source => source.manifest.id === 'source-emby');
  const mediaStore = new ClientMediaStore(await libraryDatabase(t));
  const user = '1'.repeat(32), other = '2'.repeat(32);
  let version = '4.8.0.47', profile = user, configured = false, pin = '0817', logins = 0;
  const recovering = Promise.withResolvers<void>(), finishRecovery = Promise.withResolvers<void>();
  let pauseRecovery = false;
  const outgoing: string[] = [];
  const make = () => createLibraryHub(sources, '1', { mediaStore, fetchSource: () => async (input, init) => {
    const url = new URL(String(input));
    outgoing.push(JSON.stringify([url.href, init?.body, Object.fromEntries(new Headers(init?.headers))]));
    if (url.pathname.endsWith('/Users/AuthenticateByName')) {
      logins++;
      const { Username, Pw } = JSON.parse(String(init?.body));
      if (Pw !== 'password') return new Response(null, { status: 401 });
      if (pauseRecovery) {
        recovering.resolve();
        await finishRecovery.promise;
      }
      return Response.json({ AccessToken: 'token-' + Username, ServerId: 'server',
        User: { Id: Username === 'Ava' ? user : other, Name: Username, Configuration: { ProfilePin: pin } } });
    }
    if (url.pathname.endsWith('/System/Info/Public')) return Response.json({ Id: 'server', Version: version });
    if (url.pathname.endsWith('/Users/' + user)) return Response.json({ Id: profile, ServerId: 'server',
      HasConfiguredPassword: configured, Configuration: { ProfilePin: pin } });
    if (url.pathname.endsWith('/Sessions/Logout')) return new Response(null, { status: 204 });
    throw new Error('Unexpected request ' + url.pathname);
  } });
  const input = { pluginId: 'source-emby', deviceId: 'tv', values: {
    address: 'https://movie.test/mount', username: 'Ava', password: 'password',
  } };
  const first = make();
  const { slotId } = await first.connectSlot(input);
  const bob = await first.connectSlot({ ...input, values: { ...input.values, username: 'Bob' } });
  assert.equal(await first.setProfileLock(slotId, pin), 'unsupported');
  version = '4.8.0.48';
  assert.equal(await first.setProfileLock(slotId, pin), 'unconfigured');
  configured = true;
  profile = other;
  await assert.rejects(first.setProfileLock(slotId, pin), /unauthorized/);
  profile = user;
  assert.equal(await first.setProfileLock(slotId, '817'), 'rejected');
  assert.equal(await first.setProfileLock(slotId, pin), 'accepted');
  assert.equal((await first.connectionOverview()).locked?.length, 0);
  const storage = mediaStore.scopedPluginStorage(input.pluginId, slotId);
  const stored = await Promise.all((await storage.listKeys()).map(key => storage.get(key)));
  assert.equal(JSON.stringify(stored).includes(pin), false);
  assert.equal(outgoing.some(row => row.includes(pin)), false);
  await first.selectSlot(bob.slotId);
  assert.deepEqual((await first.connectionOverview()).locked, [slotId]);
  assert.deepEqual(first.realtimeSlots().map(slot => slot.slotId), [bob.slotId]);
  await assert.rejects(first.setProfileLock(slotId, null), /forbidden/);
  await first.close();
  const hub = make();
  await hub.restorePersistedState();
  const before = outgoing.length;
  await assert.rejects(hub.browse('', 0, true, slotId), /unauthorized/);
  await assert.rejects(hub.selectSlot(slotId), /unauthorized/);
  await assert.rejects(hub.beginDeviceSignIn({ ...input, reauthenticateSlotId: slotId }), /forbidden/);
  await assert.rejects(hub.connectSlot({ ...input, reauthenticateSlotId: slotId, values: { ...input.values, password: '' } }), /unauthorized/);
  const savedOrder = async () => (await hub.connectionOverview()).slots.map(slot => slot.slotId);
  assert.deepEqual(await savedOrder(), [slotId, bob.slotId]);
  const beforeNames = (await hub.connectionOverview()).slots.map(slot => slot.serverName);
  await hub.setServerAlias(slotId, '  Home  ');
  const renamed = await hub.connectionOverview();
  assert.deepEqual(renamed.slots.map(slot => slot.serverName), ['Home', beforeNames[1]]);
  assert.deepEqual(renamed.locked, [slotId]);
  assert.equal(renamed.slots[0]!.reportedServerName, beforeNames[0]);
  await hub.setServerAlias(slotId, '    ');
  assert.deepEqual((await hub.connectionOverview()).slots.map(slot => slot.serverName), beforeNames);
  await assert.rejects(hub.setServerAlias('missing', 'Other'), /unavailable/);
  await hub.moveSlot(bob.slotId, -1);
  assert.deepEqual(await savedOrder(), [bob.slotId, slotId]);
  await hub.moveSlot(slotId, -1);
  assert.deepEqual(await savedOrder(), [slotId, bob.slotId]);
  assert.deepEqual((await hub.listSlots()).slots.map(slot => slot.slotId), [bob.slotId]);
  assert.equal(outgoing.length, before);
  pin = '0062';
  assert.equal(await hub.unlockProfile(slotId, '0817'), 'rejected');
  assert.equal(await hub.unlockProfile(slotId, pin), 'accepted');
  assert.equal(logins, 2);
  assert.equal(hub.realtimeSlots().length, 2);
  await hub.lockProfiles();
  const pending = hub.unlockProfile(slotId, pin);
  await hub.lockProfiles();
  await assert.rejects(pending, /unavailable/);
  await assert.rejects(hub.connectSlot({ ...input, reauthenticateSlotId: slotId, values: { ...input.values, password: 'bad' } }), /unauthorized/);
  assert.deepEqual((await hub.connectionOverview()).locked, [slotId]);
  pauseRecovery = true;
  const recovery = hub.connectSlot({ ...input, reauthenticateSlotId: slotId });
  await recovering.promise;
  await hub.selectSlot(bob.slotId);
  finishRecovery.resolve();
  await assert.rejects(recovery, /unavailable/);
  assert.deepEqual((await hub.connectionOverview()).locked, [slotId]);
  assert.deepEqual(hub.realtimeSlots().map(slot => slot.slotId), [bob.slotId]);
  pauseRecovery = false;
  assert.equal((await hub.connectSlot({ ...input, reauthenticateSlotId: slotId })).slotId, slotId);
  assert.equal((await hub.listSlots()).activeSlotId, bob.slotId);
  assert.deepEqual((await hub.listSlots()).slots.map(slot => slot.slotId), await savedOrder());
  assert.equal(await hub.setProfileLock(slotId, null), 'accepted');
  await hub.close();
  const final = make();
  await final.restorePersistedState();
  assert.equal(final.realtimeSlots().length, 2);
  assert.equal(await final.setProfileLock(slotId, pin), 'accepted');
  await final.lockProfiles();
  await final.removeSlot(slotId);
  assert.deepEqual((await final.connectionOverview()).slots.map(slot => slot.slotId), [bob.slotId]);
  await final.close();
});

test('source adapters restrict protocol management identities during login and SQLite restoration', async t => {
  const sources = (await discoverPluginsFromDisk()).filter(source =>
    ['source-mediamanager', 'source-jellyfin', 'source-emby'].includes(source.manifest.id));
  assert.equal(sources.length, 3);
  const mediaStore = new ClientMediaStore(await libraryDatabase(t));
  let id = '';
  const requests: string[] = [];
  const hubFor = () => createLibraryHub(sources, '1', { mediaStore, fetchSource: () => async input => {
    const path = new URL(String(input)).pathname;
    requests.push(path);
    assert.ok(path.endsWith('/Users/AuthenticateByName'));
    return Response.json({ AccessToken: 'credential', ServerId: 'server', User: { Id: id,
      Policy: { IsAdministrator: path.startsWith('/managed/'), SyncPlayAccess: 'CreateAndJoinGroups' } } });
  } });
  const first = hubFor();
  for (const source of sources) for (id of ['0'.repeat(32), '00000000-0000-0000-0000-000000000000']) {
    const root = source.manifest.id === 'source-mediamanager' ? 'managed' : 'third-party';
    const slot = await first.connectSlot({ pluginId: source.manifest.id, deviceId: 'device',
      values: { address: 'https://media.test/' + root, username: 'admin', password: '' } });
    assert.equal(slot.isApiKeyAdmin, true);
    assert.equal(slot.playable, false);
    assert.deepEqual(slot.capabilities, root === 'managed' ? ['declarativeAdmin'] : []);
  }
  assert.deepEqual(first.realtimeSlots(), []);
  await first.release();
  const restored = hubFor();
  await restored.restorePersistedState();
  const { slots } = await restored.listSlots();
  assert.equal(slots.length, 6);
  assert.deepEqual(restored.realtimeSlots(), []);
  for (const slot of slots) {
    assert.equal(slot.isApiKeyAdmin, true);
    await assert.rejects(restored.browse('', 0, true, slot.slotId), /unauthorized/);
    await assert.rejects(restored.listSyncGroups(slot.slotId), /forbidden/);
  }
  assert.equal(requests.length, 6);
  await restored.release();
});

test('sign-out in another window fences late authentication writes and an in-flight restore', async t => {
  const sql = await libraryDatabase(t);
  const primary = new ClientMediaStore(sql), secondary = new ClientMediaStore(sql);
  const entered = Promise.withResolvers<void>(), finish = Promise.withResolvers<void>();
  let write: ((value: string) => Promise<void>) | undefined;
  let disposed = 0;
  const identity = { serverId: 'server', serverName: 'Server', userId: 'viewer', playable: true, async signOut() {} };
  const plugin: SourcePlugin = {
    manifest: { id: 'auth-scope', name: 'Auth scope', slot: 'source', version: '1', sourceCapabilities: ['catalog'] },
    async connect(_, context) {
      write = value => context.storage.set('session', value);
      await write('initial');
      return identity;
    },
    async restore(context) {
      assert.equal(await context.storage.get('session'), 'current');
      entered.resolve();
      await finish.promise;
      await context.storage.set('session', 'late-restore');
      return { ...identity, dispose() { disposed++; } };
    },
  };
  const first = createLibraryHub([plugin], '1', { mediaStore: primary });
  const slot = await first.connectSlot({ pluginId: plugin.manifest.id, deviceId: 'test', values: {} });
  const storage = secondary.scopedPluginStorage(slot.pluginId, slot.slotId);
  assert.equal(await storage.get('session'), 'initial');
  await write!('current');
  assert.equal(await storage.get('session'), 'current');
  assert.equal(await secondary.confirmConnection({ ...slot, userId: 'unrelated' }, true), false);
  assert.equal(await secondary.confirmConnection({ ...slot, deviceId: 'other' }, false), false);
  const reader = createLibraryHub([plugin], '1', { mediaStore: secondary });
  const pending = reader.restorePersistedState();
  await entered.promise;
  await secondary.deleteConnectionSlot(slot.slotId);
  await write!('late-original');
  finish.resolve();
  await pending;
  assert.equal(disposed, 1);
  assert.equal(await secondary.confirmConnection(slot, true), false);
  assert.deepEqual((await reader.listSlots()).slots, []);
  assert.deepEqual(await storage.listKeys(), []);
  await Promise.all([reader.close(), first.close()]);
});

test('recovering a PIN profile after failed restore verifies the saved lock before replacing credentials', async t => {
  const mediaStore = new ClientMediaStore(await libraryDatabase(t));
  const plugin: SourcePlugin = {
    manifest: {
      id: 'personal-archive', name: 'Archive', version: '1', slot: 'source',
      sourceCapabilities: ['playback', 'profileLock', 'offlineDownload', 'deviceSignIn'],
      uiSchema: { version: 1, sections: [{ id: 'login', title: 'Login', fields: [
        { id: 'pass', kind: 'secret', label: 'Password', autocomplete: 'current-password' },
      ] }] },
    },
    async connect(values, { storage }) {
      assert.equal(await storage.get('lock'), null);
      await storage.set('token', String(values.ticket));
      return {
        serverId: 's1', serverName: 'Server', userId: 'u1', accountKind: 'user', playable: true,
        async profileLockEnabled() { return await storage.get('lock') === 'on'; },
        async setProfileLock(enabled) { await storage.set('lock', enabled ? 'on' : 'off'); },
        async verifyProfilePin(pin) { return pin === '7412' ? 'accepted' : 'rejected'; },
        async openDownload() { return new Response('media'); },
        async signOut() {},
      };
    },
    async beginDeviceSignIn(values, context) {
      return { code: 'ABCD', expiresAtMs: Date.now() + 60000, pollIntervalMs: 1000, poll: () => plugin.connect(values, context) };
    },
    async restore() { throw new Error('unavailable'); },
  };
  const make = () => createLibraryHub([plugin], '1', { mediaStore });
  const first = make();
  const input = { pluginId: plugin.manifest.id, deviceId: 'tv', values: { ticket: 'original', pass: 'password' } };
  const { slotId } = await first.connectSlot(input);
  assert.equal(await first.setProfileLock(slotId, '7412'), 'accepted');
  await first.release();

  const hub = make();
  await hub.restorePersistedState();
  const unavailable = await hub.connectionOverview();
  assert.deepEqual(unavailable.unavailable, [slotId]);
  assert.deepEqual(accessibleMediaSlots(unavailable, 'downloads'), []);
  const retry = { ...input, reauthenticateSlotId: slotId, values: { pass: 'password', ticket: 'next' } };
  await assert.rejects(hub.connectSlot({ ...retry, values: { ...retry.values, pass: '' } }), /unauthorized/);
  const challenge = await hub.beginDeviceSignIn(retry);
  await assert.rejects(hub.pollDeviceSignIn(challenge.id), /unauthorized/);
  const storage = mediaStore.scopedPluginStorage(input.pluginId, slotId);
  assert.equal(await storage.get('token'), 'original');
  assert.deepEqual((await hub.listSlots()).slots, []);

  await hub.connectSlot(retry);
  assert.equal(await storage.get('token'), 'next');
  const renewed = await hub.connectionOverview();
  assert.deepEqual(renewed.protectedSlots, [slotId]);
  assert.deepEqual(accessibleMediaSlots(renewed, 'downloads').map(slot => slot.slotId), [slotId]);
  await hub.lockProfiles();
  assert.deepEqual((await hub.connectionOverview()).locked, [slotId]);
  assert.deepEqual(accessibleMediaSlots(await hub.connectionOverview(), 'downloads'), []);
  assert.equal(await hub.unlockProfile(slotId, '7412'), 'accepted');
  await hub.release();
});

test('a provider cannot change the credential kind of a persisted identity during restoration', async t => {
  const mediaStore = new ClientMediaStore(await libraryDatabase(t));
  let disposed = 0;
  const identity = { serverId: 'server', serverName: 'Server', userId: 'opaque', async signOut() {} };
  const plugin: SourcePlugin = {
    manifest: { id: 'opaque-accounts', name: 'Opaque accounts', slot: 'source', version: '1', sourceCapabilities: ['playback'] },
    async connect() { return { ...identity, playable: true, accountKind: 'user' }; },
    async restore() { return { ...identity, playable: true, accountKind: 'admin-api-key', dispose() { disposed++; } }; },
  };
  const first = createLibraryHub([plugin], '1', { mediaStore });
  const slot = await first.connectSlot({ pluginId: plugin.manifest.id, deviceId: 'device', values: {} });
  await first.release();
  const restored = createLibraryHub([plugin], '1', { mediaStore });
  await restored.restorePersistedState();
  assert.deepEqual((await restored.listSlots()).slots, []);
  assert.equal(disposed, 1);
  await assert.rejects(restored.browse('', 0, false, slot.slotId), /unauthorized/);
  await restored.release();
});

test('same-address renewal revokes old plugin heaps and refreshes the other window without losing the account', async t => {
  const sql = await libraryDatabase(t);
  const mediaStore = new ClientMediaStore(sql), secondary = new ClientMediaStore(sql);
  const scopes: import('../../packages/plugin-sdk/src/index.ts').ScopedStorage[] = [];
  const restored: string[] = [];
  const input = { pluginId: 'rotating', deviceId: 'desk', values: { credential: 'original' } };
  function session(storage: typeof scopes[number]) {
    scopes.push(storage);
    return { serverId: 'cinema', userId: 'viewer', serverName: 'Home', address: 'https://library.test/', playable: true,
      async signOut() {}, async dispose() { await storage.delete('session'); } };
  }
  const plugin: SourcePlugin = {
    manifest: { id: input.pluginId, name: 'Movies', slot: 'source', version: '1', sourceCapabilities: ['catalog', 'playback'] },
    async connect(values, context) {
      await context.storage.set('session', String(values.credential));
      return session(context.storage);
    },
    async restore(context) {
      restored.push(String(await context.storage.get('session')));
      return session(context.storage);
    },
  };
  const first = createLibraryHub([plugin], '1', { mediaStore });
  const second = createLibraryHub([plugin], '1', { mediaStore: secondary });
  const original = await first.connectSlot(input);
  const saved = mediaStore.scopedPluginStorage(input.pluginId, original.slotId);
  await saved.set('bookmark', 'page 7');
  await second.restorePersistedState();
  assert.deepEqual(restored, ['original']);
  const login = async (credential: string) => first.connectSlot({ ...input, values: { credential }, reauthenticateSlotId: original.slotId });
  const fresh = await login('fresh');
  assert.equal(fresh.slotId, original.slotId);
  assert.equal(fresh.loginRevision, 1);
  assert.equal(await saved.get('session'), 'fresh');
  assert.equal(await secondary.confirmConnection(original, false), false);
  assert.equal(await secondary.confirmConnection(original, { ...original, credentials: { session: 'late' } }), false);
  await assert.rejects(second.connectSlot({ ...input, reauthenticateSlotId: original.slotId }), /unavailable/);
  assert.equal(scopes.length, 3);
  for (const old of scopes.slice(0, 2)) {
    assert.equal(await old.get('session'), null);
    assert.deepEqual(await old.listKeys(), []);
    await old.set('session', 'late');
    await old.delete('bookmark');
  }
  assert.equal(await scopes[2]!.get('bookmark'), 'page 7');
  await scopes[2]!.set('session', 'refreshed');
  await second.restorePersistedState();
  assert.deepEqual(restored, ['original', 'refreshed']);
  assert.equal((await second.listSlots()).slots[0]!.loginRevision, 1);
  assert.equal((await login('third')).loginRevision, 2);
  await second.close();
  assert.equal(await saved.get('session'), 'third');
  assert.equal(await saved.get('bookmark'), 'page 7');
  await first.removeSlot(original.slotId);
  assert.deepEqual(await saved.listKeys(), []);
  await first.close();
});

test('plugin calls during a credential commit follow its winning login revision or fail together', async t => {
  for (const conflict of [false, true]) {
    const sql = await libraryDatabase(t);
    const mediaStore = new ClientMediaStore(sql), other = new ClientMediaStore(sql);
    const scopes: import('../../packages/plugin-sdk/src/index.ts').ScopedStorage[] = [];
    const plugin: SourcePlugin = {
      manifest: { id: 'renewal', name: 'Movies', slot: 'source', version: '1', sourceCapabilities: ['catalog', 'playback'] },
      async connect(values, context) {
        scopes.push(context.storage);
        await context.storage.set('session', String(values.credential));
        return { serverId: 'movies', userId: 'viewer', serverName: 'Home', playable: true, async signOut() {} };
      },
    };
    const hub = createLibraryHub([plugin], '1', { mediaStore });
    const input = { pluginId: plugin.manifest.id, deviceId: 'desk', values: { credential: 'original' } };
    const original = await hub.connectSlot(input);
    const saved = other.scopedPluginStorage(input.pluginId, original.slotId);
    await saved.set('bookmark', 'page 7');
    await saved.set('temporary', 'remove');
    const started = Promise.withResolvers<void>(), finish = Promise.withResolvers<void>();
    const confirm = mediaStore.confirmConnection.bind(mediaStore);
    const delay = t.mock.method(mediaStore, 'confirmConnection', async (...args: Parameters<typeof confirm>) => {
      if (typeof args[1] === 'object') { started.resolve(); await finish.promise; }
      return confirm(...args);
    });
    const login = hub.connectSlot({ ...input, values: { credential: 'fresh' }, reauthenticateSlotId: original.slotId });
    await Promise.race([started.promise, login.then(() => assert.fail('Renewal skipped the credential commit'))]);
    delay.mock.restore();
    const next = scopes[1]!;
    const calls = Promise.allSettled([next.get('bookmark'), next.listKeys(), next.set('session', 'rotated'), next.delete('temporary')]);
    assert.equal(await saved.get('session'), 'original');
    assert.equal(await saved.get('temporary'), 'remove');
    if (conflict) assert.equal(await other.confirmConnection(original, { ...original, credentials: { session: 'other' } }), true);
    finish.resolve();
    if (conflict) {
      await assert.rejects(login, /unavailable/);
      for (const result of await calls) {
        assert.equal(result.status, 'rejected');
        assert.match(String(result.reason), /unavailable/);
      }
      assert.equal(await saved.get('session'), 'other');
      assert.equal(await saved.get('temporary'), 'remove');
    } else {
      assert.equal((await login).loginRevision, 1);
      const [bookmark, keys, write, remove] = await calls;
      assert.deepEqual(bookmark, { status: 'fulfilled', value: 'page 7' });
      assert.equal(keys.status, 'fulfilled');
      assert.ok(keys.value.includes('bookmark'));
      assert.equal(write.status, 'fulfilled');
      assert.equal(remove.status, 'fulfilled');
      assert.equal(await saved.get('session'), 'rotated');
      assert.equal(await saved.get('temporary'), null);
    }
    await hub.close();
  }
});

test('renewal preserves scoped data and checks the account before admitting any new credential writes', async t => {
  const mediaStore = new ClientMediaStore(await libraryDatabase(t));
  let restored = false;
  const plugin: SourcePlugin = {
    manifest: { id: 'renew-test', name: 'Test', slot: 'source', version: '1', sourceCapabilities: ['catalog', 'playback'] },
    async connect(values, context) {
      await context.storage.set('session', String(values.credential));
      await context.storage.set('auxiliary', String(values.user));
      return { userId: String(values.user), serverName: 'Server', serverId: 'original', playable: true, async signOut() {} };
    },
    async restore(context) {
      if (!restored) throw new Error('unauthorized');
      return { userId: String(await context.storage.get('auxiliary')), serverName: 'Server',
        serverId: 'original', playable: true, async signOut() {} };
    },
  };
  const make = () => createLibraryHub([plugin], '1', { mediaStore });
  const first = make();
  const login = { pluginId: 'renew-test', deviceId: 'device', values: { user: 'one', credential: 'original' } };
  const one = await first.connectSlot(login);
  assert.equal((await first.connectionOverview()).merged, false);
  const two = await first.connectSlot({ ...login, values: { user: 'two', credential: 'other' } });
  assert.equal((await first.connectionOverview()).merged, true);
  await first.selectSlot(one.slotId);
  await first.writePreference('preferred_slot', one.slotId);
  await first.writePreference('view_scope', 'single');
  const scope = mediaStore.scopedPluginStorage(one.pluginId, one.slotId);
  await scope.set('reader', 'bookmark');
  await first.release();
  const second = make();
  await second.restorePersistedState();
  const stale = await second.connectionOverview();
  assert.equal(stale.unavailable.length, 2);
  assert.equal(stale.landing, 'home');
  assert.equal(stale.activeSlotId, one.slotId);
  assert.equal(stale.preferredSlotId, one.slotId);
  assert.equal(stale.merged, false);
  assert.deepEqual(await second.moveSlot(one.slotId, 1), { slots: [], activeSlotId: undefined });
  assert.deepEqual((await second.connectionOverview()).slots.map(slot => slot.slotId), [two.slotId, one.slotId]);
  const retry = (user: string) => second.connectSlot({ ...login, values: { user, credential: 'fresh' }, reauthenticateSlotId: one.slotId });
  await assert.rejects(retry('two'), /identity-mismatch/);
  assert.equal(await scope.get('session'), 'original');
  assert.equal(await scope.get('auxiliary'), 'one');
  const renewed = await retry('one');
  assert.equal(renewed.slotId, one.slotId);
  assert.equal(await scope.get('session'), 'fresh');
  assert.equal(await scope.get('reader'), 'bookmark');
  assert.equal((await second.connectionOverview()).slots.length, 2);
  assert.equal((await second.connectionOverview()).unavailable.length, 1);
  await second.release();
  restored = true;
  const last = make();
  await last.restorePersistedState();
  assert.equal((await last.connectionOverview()).unavailable.length, 0);
  assert.deepEqual((await last.listSlots()).slots.map(slot => slot.slotId), [two.slotId, one.slotId]);
  assert.equal((await last.listSlots()).activeSlotId, one.slotId);
  await last.removeSlot(one.slotId);
  assert.equal(await last.readPreference('preferred_slot'), null);
  assert.notEqual((await last.connectionOverview()).preferredSlotId, one.slotId);
  await last.release();
});

test('a reconnect at the end of a queue flush starts a second drain', async t => {
  const store = new ClientMediaStore(await libraryDatabase(t));
  const hub = createLibraryHub(await discoverPluginsFromDisk(), '0.1.0', { mediaStore: store });
  const entered = Promise.withResolvers<void>();
  const lastBatch = Promise.withResolvers<Awaited<ReturnType<WatchSyncEngine['flushOfflineQueue']>>>();
  const drain = t.mock.method(WatchSyncEngine.prototype, 'flushOfflineQueue', () => {
    entered.resolve();
    return lastBatch.promise;
  });
  const first = hub.flushWatchQueue();
  await entered.promise;
  // The reconnect and the first drain are both notified by the same batch.
  const second = lastBatch.promise.then(() => hub.flushWatchQueue());
  lastBatch.resolve({ replayedHubCount: 0, replayedOriginCount: 0 });
  await Promise.all([first, second]);
  assert.equal(drain.mock.callCount(), 2);
  await hub.close();
});

test('playback and favorites reach only the originating service and the selected durable watch hub', async t => {
  const sqlite = await libraryDatabase(t);
  const plugins = await discoverPluginsFromDisk();
  const store = new ClientMediaStore(sqlite);
  const hub = createLibraryHub(plugins, '0.1.0', { mediaStore: store });
  const sourceUser = '1'.repeat(32), movie = '2'.repeat(32), cut = '3'.repeat(32);
  const alice = 'a'.repeat(32), bob = 'b'.repeat(32);
  const uploads: { token: string; event: CrossSourceWatchEvent }[] = [];
  const historyReaders: string[] = [];
  let lastCursor: unknown;
  const originRequests: string[] = [];
  let online = false;
  let changeDestination: (() => Promise<void>) | undefined;
  const json = (res: import('node:http').ServerResponse, status: number, data: unknown) =>
    res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(data));
  const hubAddress = await listen(t, createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const body = await readJson(req);
    if (url.pathname === '/Users/AuthenticateByName') {
      const username = String(body?.Username), id = username === 'Alice' ? alice : bob;
      return json(res, 200, { ServerId: 'watch-hub', User: { Id: id, Name: username }, AccessToken: id });
    }
    const token = req.headers.authorization?.match(/Token="([^"]+)"/)?.[1] ?? '';
    if (url.pathname === '/Users/Me/ExternalWatchHistory' && req.method === 'GET') {
      historyReaders.push(token);
      if (token !== alice) return json(res, 403, {});
      await changeDestination?.();
      const current = { domain: 'movie', originServerId: 'watch-origin', originProfileId: sourceUser, originItemId: movie,
        editionKey: cut, providerIds: { tmdb: '221' }, updatedAt: 123 };
      if (url.searchParams.get('StartIndex') === '0') return json(res, 200, { Items: [current], NextStartIndex: 1 });
      return json(res, 200, { Items: [{ ...current, originServerId: 'detached', editionKey: 'secret-id' },
        { ...current, providerIds: { tmdb: '222' } }], NextStartIndex: lastCursor });
    }
    if (url.pathname === '/Users/Me/ExternalWatchHistory' && Array.isArray(body) && [alice, bob].includes(token)) {
      if (!online) return json(res, 503, {});
      for (const event of body as CrossSourceWatchEvent[]) uploads.push({ token, event });
      await changeDestination?.();
      return json(res, 200, { Accepted: body.length });
    }
    return json(res, 404, {});
  }));
  const originAddress = await listen(t, createServer(async (req, res) => {
    const path = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
    await readJson(req);
    originRequests.push(`${req.method} ${path}`);
    if (path === '/Users/AuthenticateByName') {
      return json(res, 200, { ServerId: 'watch-origin', User: { Id: sourceUser, Name: 'Origin' }, AccessToken: 'origin-token' });
    }
    if (path === `/Users/${sourceUser}/Items/${movie}`) {
      return json(res, 200, { Id: movie, Name: 'Watch', Type: 'Movie', RunTimeTicks: 1_000_000_000,
        UserData: { Played: false, IsFavorite: false }, ProviderIds: { Tmdb: '221' }, MediaSources: [{ Id: cut, Container: 'mp4' }] });
    }
    if (path === `/Items/${movie}/PlaybackInfo`) {
      return json(res, 200, { PlaySessionId: '9'.repeat(32), MediaSources: [{ Id: cut, Container: 'mp4', SupportsDirectPlay: true,
        MediaStreams: [{ Type: 'Video', Index: 0, Codec: 'h264' }, { Type: 'Audio', Index: 1, Codec: 'aac' }] }] });
    }
    if (path.startsWith('/Sessions/Playing') || path === '/UserFavoriteItems/' + movie) return res.writeHead(204).end();
    return json(res, 404, {});
  }));
  const connect = (pluginId: string, username: string, address: string) => hub.connectSlot({ pluginId,
    deviceId: username, values: { address, username, password: 'fixture' } });
  const origin = await connect('source-jellyfin', 'Origin', originAddress);
  const receiver = await connect('source-mediamanager', 'Alice', hubAddress);
  const other = await connect('source-mediamanager', 'Bob', hubAddress);
  const detail = await hub.details(movie, undefined, origin.slotId);
  assert.equal((await hub.watchSyncDestinations())[0]?.targetSlotId, null);
  const secondWindow = new ClientMediaStore(sqlite);
  const partial = createLibraryHub(plugins.map((plugin): SourcePlugin => plugin.manifest.id !== receiver.pluginId ? plugin : {
    ...plugin,
    async restore(context) {
      if (context.deviceId === receiver.deviceId) throw new Error('offline');
      return plugin.restore!(context);
    },
  }), '0.1.0', { mediaStore: secondWindow });
  await partial.restorePersistedState();
  const choice = (await partial.watchSyncDestinations()).find(row => row.originSlotId === origin.slotId)!;
  assert.equal(choice.targetSlotId, null, 'a failed restore must not silently choose another account');
  assert.equal(choice.candidates.find(row => row.slotId === receiver.slotId)?.unavailable, true);
  assert.ok(choice.candidates.some(row => row.slotId === other.slotId && !row.unavailable));
  await assert.rejects(partial.setWatchSyncDestination(origin.slotId, receiver.slotId), /forbidden/);
  online = true;
  await partial.setFavorite(detail, true);
  await partial.flushWatchQueue();
  assert.equal((await store.pendingWatchEvents(receiver.slotId)).length, 0);
  assert.equal((await store.pendingWatchEvents(other.slotId)).length, 0);
  assert.equal(uploads.length, 0);
  await hub.setWatchSyncDestination(origin.slotId, receiver.slotId);
  await hub.flushWatchQueue();
  assert.equal((await partial.watchSyncDestinations())[0]?.targetSlotId, receiver.slotId);
  await partial.setFavorite(detail, false);
  await partial.flushWatchQueue();
  assert.equal((await store.pendingWatchEvents(receiver.slotId)).length, 1);
  assert.equal(uploads.length, 0);
  await assert.rejects(partial.listWatchStates(detail), /unsupported/);
  await partial.release();
  online = false;
  const prepared = await hub.prepare(movie, 0, HOST_PLAYBACK_MIME_TYPES, true,
    { slotId: origin.slotId, mediaSourceId: cut, watchItem: detail });
  await hub.update(prepared.id, 'start', 0, false);
  await hub.update(prepared.id, 'progress', 35, false);
  await hub.update(prepared.id, 'stop', 100, true, undefined, true);
  await hub.flushWatchQueue();
  const pending = await store.pendingWatchEvents(receiver.slotId);
  assert.equal(pending.length, 3);
  assert.equal((await store.pendingWatchEvents(other.slotId)).length, 0);
  assert.equal(uploads.length, 0);
  const local = await store.getWatchProgress(origin.slotId, movie, cut);
  assert.deepEqual(local && [local.positionSeconds, local.played, local.synced], [100, true, true]);

  online = true;
  await store.upsertConnectionSlot({ ...origin, capabilities: origin.capabilities.filter(capability => capability !== 'photos') });
  const reopened = createLibraryHub(plugins, '0.1.0', { mediaStore: new ClientMediaStore(sqlite) });
  await reopened.restorePersistedState();
  assert.ok((await reopened.listSlots()).slots.find(slot => slot.slotId === origin.slotId)?.capabilities.includes('photos'));
  await reopened.flushWatchQueue();
  assert.equal((await store.pendingWatchEvents(receiver.slotId)).length, 0);
  assert.deepEqual(uploads.map(upload => upload.event.eventId).sort(), pending.map(event => event.eventId).sort());
  assert.ok(uploads.every(({ token, event }) => token === alice && event.originProfileId === sourceUser && event.editionKey === cut));
  assert.deepEqual(originRequests.filter(request => request.includes('/Sessions/Playing')),
    ['POST /Sessions/Playing', 'POST /Sessions/Playing/Progress', 'POST /Sessions/Playing/Stopped']);
  assert.deepEqual(originRequests.filter(request => request.includes('FavoriteItems')),
    [`POST /UserFavoriteItems/${movie}`, `DELETE /UserFavoriteItems/${movie}`]);
  const first = await reopened.listWatchStates(detail);
  assert.equal(first.next, 1);
  assert.equal(first.entries[0]?.editionLabel, 'Watch');
  assert.match(first.entries[0]?.sourceLabel ?? '', /Origin/);
  const last = await reopened.listWatchStates(detail, first.next!);
  assert.equal(last.next, null);
  assert.equal(last.entries.length, 1);
  assert.equal(last.entries[0]?.editionLabel, undefined);
  assert.equal(last.entries[0]?.sourceLabel, undefined);
  await assert.rejects(reopened.listWatchStates({ ...detail, providerIds: { musicbrainz: 'id' } }), /forbidden/);
  assert.ok(!originRequests.some(request => request.includes('ExternalWatchHistory')));

  // Change the destination in a different window while the first request
  // is in flight. Its acknowledgment cannot authorize the next 100 entries.
  for (let index = 0; index < 101; ++index) {
    await store.enqueueWatchEvent(receiver.slotId, origin.slotId, {
      ...pending[0]!, eventId: 'offline-' + index, updatedAt: 1000 + index,
    });
  }
  changeDestination = async () => {
    changeDestination = undefined;
    await secondWindow.setWatchSyncDestination(origin.slotId, other.slotId);
  };
  await reopened.flushWatchQueue();
  await reopened.flushWatchQueue();
  assert.equal(uploads.length, 103);
  assert.deepEqual((await store.pendingWatchEvents(receiver.slotId)).map(row => row.eventId), ['offline-100']);
  assert.equal((await store.pendingWatchEvents(other.slotId)).length, 0);
  // The first page belongs to Alice. A stale continuation must not even
  // issue a request to Bob after a preference change in another window.
  await assert.rejects(reopened.listWatchStates(detail, first.next!, receiver.slotId), /configuration-changed/);
  assert.deepEqual(historyReaders.splice(0), [alice, alice]);
  await reopened.setWatchSyncDestination(origin.slotId, receiver.slotId);
  lastCursor = null;
  assert.deepEqual(await reopened.listWatchStates(detail, first.next!, receiver.slotId), last);
  const invalidCursors = [1, 0, -1, 1.5, '2', Number.MAX_SAFE_INTEGER + 1];
  for (const cursor of invalidCursors) {
    lastCursor = cursor;
    await assert.rejects(reopened.listWatchStates(detail, first.next!, receiver.slotId), /response/);
  }
  assert.deepEqual(historyReaders.splice(0), Array(invalidCursors.length + 1).fill(alice));
  await reopened.flushWatchQueue();
  assert.equal(uploads.length, 104);
  assert.equal(uploads.at(-1)?.event.eventId, 'offline-100');
  assert.ok(uploads.every(({ token }) => token === alice));
  assert.equal((await store.pendingWatchEvents(receiver.slotId)).length, 0);
  changeDestination = () => secondWindow.setWatchSyncDestination(origin.slotId, null);
  await assert.rejects(reopened.listWatchStates(detail), /configuration-changed/);
  await assert.rejects(reopened.listWatchStates(detail), /unsupported/);
  const localDetail = { ...detail, slotId: receiver.slotId };
  assert.equal((await reopened.listWatchStates(localDetail, 0, receiver.slotId)).next, 1);
  changeDestination = () => secondWindow.deleteConnectionSlot(receiver.slotId);
  const prior = originRequests.length;
  await assert.rejects(reopened.listWatchStates(localDetail, 0, receiver.slotId), /configuration-changed/);
  assert.equal(originRequests.length, prior, 'a stale page cannot request edition names from other accounts');
  await assert.rejects(reopened.listWatchStates(localDetail), /unsupported/);
  assert.deepEqual(historyReaders, [alice, alice, alice]);
});

test('library hub discovers plugins dynamically, enforces defaultEnabled=false, merges with two-level priority and isolates playback reporting', async t => {
  const discovered = await discoverPluginsFromDisk();
  const mediaStore = new ClientMediaStore(await libraryDatabase(t));
  const hub = createLibraryHub(discovered, '0.1.0', { mediaStore });

  // Verify manifest-driven discovery and capability-based ordering without hardcoding names.
  const initialPlugins = await hub.listPlugins();
  assert.deepEqual(initialPlugins.map(plugin => plugin.id).sort(), discovered.map(plugin => plugin.manifest.id).sort());
  const tvSources = discovered.filter(plugin => plugin.manifest.requiredHostCapabilities?.includes('tvRemote'));
  assert.ok(tvSources.length);
  for (const { manifest } of tvSources) {
    const source = initialPlugins.find(plugin => plugin.id === manifest.id)!;
    assert.ok(source.playable);
    assert.equal(source.enabled, false);
  }
  assert.equal(initialPlugins[0]?.capabilities.includes('crossSourceSyncHub'), true);
  const metadataPlugin = initialPlugins.find(p => !p.playable)!;
  assert.ok(metadataPlugin);
  assert.equal(metadataPlugin.defaultEnabled, false);
  assert.equal(metadataPlugin.enabled, false);

  // Connecting a disabled (defaultEnabled: false) plugin must be rejected until explicitly enabled.
  await assert.rejects(
    hub.connectSlot({ pluginId: metadataPlugin.id, values: { apiToken: 'tok' }, deviceId: 'dev-meta' }),
    /forbidden/,
  );

  const mmUser = '1'.repeat(32), mmToken = 'a'.repeat(32), mmMovie = '2'.repeat(32), mmHidden = '5'.repeat(32);
  const jfUser = '3'.repeat(32), jfToken = 'b'.repeat(32), jfMovie = '4'.repeat(32);
  const mmPlaybackCalls: string[] = [];
  const jfPlaybackCalls: string[] = [];
  const jfAuthHeaders: string[] = [];
  let hiddenSearches = 0, discoveryReads = 0, personalReads = 0;
  let jfLoggedOut = false;

  const mmUrl = await listen(t, createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    await readJson(req);
    const json = (status: number, value: unknown) => res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(value));
    if (url.pathname === '/Users/AuthenticateByName') {
      json(200, { ServerId: 'mm-srv', User: { Id: mmUser, Name: 'Alice' }, AccessToken: mmToken });
      return;
    }
    if (url.pathname === '/Users/Me/Items/ByProviderIds') {
      personalReads++;
      const found = url.searchParams.get('tmdb') === '8888' && !url.searchParams.has('SearchTerm');
      if (found) hiddenSearches++;
      const Items = found ? [{ Id: mmHidden, Type: 'Movie', Name: 'Secret de famille', ProviderIds: { Tmdb: '8888' } }] : [];
      json(200, { Items, TotalRecordCount: Items.length, StartIndex: 0 });
      return;
    }
    if (url.pathname === `/Users/${mmUser}/Items`) {
      personalReads++;
      const all = [
        { Id: mmMovie, Type: 'Movie', Name: 'Blade Runner (NAS Cut)', ProductionYear: 1982, PremiereDate: '1982-06-25T00:00:00Z', ProviderIds: { Tmdb: '78', Imdb: 'tt0083658' } },
      ];
      json(200, { Items: all, TotalRecordCount: all.length });
      return;
    }
    if (url.pathname.startsWith('/Sessions/Playing')) {
      mmPlaybackCalls.push(url.pathname);
      res.writeHead(204).end();
      return;
    }
    if (url.pathname === '/Sessions/Logout') { res.writeHead(204).end(); return; }
    json(404, {});
  }));

  const jfUrl = await listen(t, createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (typeof req.headers.authorization === 'string') jfAuthHeaders.push(req.headers.authorization);
    await readJson(req);
    const json = (status: number, value: unknown) => res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(value));
    if (url.pathname === '/Users/AuthenticateByName') {
      json(200, { ServerId: 'jf-srv', User: { Id: jfUser, Name: 'Bob' }, AccessToken: jfToken });
      return;
    }
    if (url.pathname === `/Users/${jfUser}/Items`) {
      json(200, {
        Items: [{
          Id: jfMovie, Type: 'Movie', Name: 'Blade Runner (Third-Party)', ProductionYear: 1982,
          PremiereDate: '1982-06-25T00:00:00Z', ProviderIds: { Tmdb: '78' },
        }],
        TotalRecordCount: 1,
      });
      return;
    }
    if (url.pathname === `/Users/${jfUser}/Items/${jfMovie}`) {
      json(200, {
        Id: jfMovie, Type: 'Movie', Name: 'Blade Runner (Third-Party)', ProductionYear: 1982,
        Overview: 'Served from external server.', RunTimeTicks: 70200000000,
        MediaSources: [{ Id: jfMovie, Name: '4K Remux', RunTimeTicks: 70200000000, Container: 'mp4' }],
      });
      return;
    }
    if (url.pathname === `/Items/${jfMovie}/PlaybackInfo`) {
      json(200, {
        PlaySessionId: '9'.repeat(32),
        MediaSources: [{
          Id: jfMovie, Container: 'mp4', SupportsDirectPlay: true,
          MediaStreams: [{ Type: 'Video', Index: 0, Codec: 'h264' }, { Type: 'Audio', Index: 1, Codec: 'aac' }],
        }],
      });
      return;
    }
    if (url.pathname.startsWith('/Sessions/Playing')) {
      jfPlaybackCalls.push(url.pathname);
      res.writeHead(204).end();
      return;
    }
    if (url.pathname === '/Sessions/Logout') { jfLoggedOut = true; res.writeHead(204).end(); return; }
    json(404, {});
  }));

  const languages: (string | null)[] = [], posterRequests: (string | null)[] = [];
  const tmdbUrl = await listen(t, createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (req.headers.authorization !== 'Bearer meta-secret') { res.writeHead(401).end(); return; }
    if (url.pathname === '/movie/8888') {
      discoveryReads++;
      posterRequests.push(url.searchParams.get('include_image_language'));
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({
        id: 8888, title: 'Hidden Gem', overview: 'Full discovery details', external_ids: { imdb_id: 'tt8888' },
        poster_path: '/main.jpg', images: { posters: [
          { iso_639_1: null, file_path: '/plain.jpg' },
          { iso_639_1: 'en', file_path: '/english.jpg' },
          { iso_639_1: 'zh', file_path: '//elsewhere.test/leak.jpg' },
          { iso_639_1: 'zh', file_path: '/chinese.jpg' },
        ] },
      }));
      return;
    }
    if (url.pathname === '/discover/movie') {
      languages.push(url.searchParams.get('language'));
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({
        total_pages: 1,
        results: [
          { id: 78, title: 'Blade Runner (Official Metadata)', release_date: '1982-06-25', overview: 'Metadata blurb' },
          { id: 8888, original_title: 'Hidden Gem', original_language: 'en', release_date: '2025-05-01', overview: 'Discoverable via on-demand search' },
          { id: 999999, title: 'Far Future Unreleased', release_date: '2099-10-01', overview: 'Future placeholder' },
        ],
      }));
      return;
    }
    res.writeHead(404).end();
  }));

  // Explicitly opt in to the disabled metadata plugin.
  await hub.setPluginEnabled(metadataPlugin.id, true);

  const mmSlot = await hub.connectSlot({
    pluginId: 'source-mediamanager',
    values: { address: mmUrl, username: 'Alice', password: 'pw' },
    deviceId: 'd'.repeat(32),
    serverName: 'Home NAS',
  });
  const jfSlot = await hub.connectSlot({
    pluginId: 'source-jellyfin',
    values: { address: jfUrl, username: 'Bob', password: 'pw' },
    deviceId: 'e'.repeat(32),
    serverName: 'Friends Server',
  });
  const metaSlot = await hub.connectSlot({
    pluginId: metadataPlugin.id,
    values: { apiToken: 'meta-secret', baseUrl: tmdbUrl },
    deviceId: 'f'.repeat(32),
    serverName: 'Metadata Catalog',
  });

  // Plugin-owned third-party switches default strictly to false inside isolated scoped storage.
  const preferences = mediaStore.scopedPluginStorage(jfSlot.pluginId, jfSlot.slotId);
  assert.equal(await preferences.get('externalProxy'), 'false');
  assert.equal(await preferences.get('danmuProbe'), 'false');
  assert.ok(jfAuthHeaders.length > 0);
  assert.ok(jfAuthHeaders.every(header => header.includes('Client="MediaManager"')));

  // Default merged sort filters future unreleased items and orders newest release descending.
  const nowMs = Date.parse('2026-12-08T00:00:00Z');
  const first = await hub.browseMerged('movie', '', { nowMs });
  assert.equal(first.warnings.length, 0);
  assert.deepEqual(first.entries.map(e => e.title), ['Hidden Gem', 'Blade Runner (NAS Cut)']);

  // The personal edition has a different title and can only be found by provider ID.
  const hiddenEntry = first.entries[0]!;
  assert.equal(hiddenEntry.metadataOnlyFallback, true);
  assert.equal(discoveryReads, 0);
  const resolved = await hub.resolveMergedEntry(hiddenEntry);
  assert.equal(resolved.metadataOnlyFallback, false);
  assert.equal(resolved.targetSlotId, mmSlot.slotId);
  assert.equal(resolved.providerIds.imdb, 'tt8888');
  const resolvedHidden = resolved.playableSources;
  assert.equal(resolvedHidden.length, 1);
  assert.equal(resolvedHidden[0]?.slotId, mmSlot.slotId);
  assert.equal(resolvedHidden[0]?.itemId, mmHidden);
  assert.equal(hiddenSearches, 1);
  assert.deepEqual((await hub.resolveMergedEntry(hiddenEntry)).playableSources, resolvedHidden);
  assert.equal(hiddenSearches, 1, 'A fresh local match avoids repeating the identity lookup on that account');
  assert.equal(discoveryReads, 2, 'Opening discovery details again issues a new request');
  assert.ok(resolved.posterUrl?.endsWith('/english.jpg'));
  await hub.writePreference('metadata_locale', 'zh-HK');
  await hub.writePreference('ui_locale', 'fr-FR');
  await hub.writePreference('collator_locale', 'de-DE');
  const localized = await hub.browseMerged('movie', '', { nowMs });
  assert.equal(localized.entries[0]?.titleLanguage, 'en');
  assert.equal(localized.entries[0]?.overviewLanguage, 'zh-HK');
  const localizedDetails = await hub.resolveMergedEntry(hiddenEntry);
  assert.ok(localizedDetails.posterUrl?.endsWith('/chinese.jpg'));
  assert.equal(localizedDetails.titleLanguage, 'zh-HK');
  assert.equal(localizedDetails.overviewLanguage, 'zh-HK');
  await hub.writePreference('metadata_locale', 'follow-ui');
  await hub.browseMerged('movie', '', { nowMs });
  assert.ok((await hub.resolveMergedEntry(hiddenEntry)).posterUrl?.endsWith('/english.jpg'));
  await hub.writePreference('ui_locale', 'system');
  await hub.browseMerged('movie', '', { nowMs });
  await hub.resolveMergedEntry(hiddenEntry);
  assert.deepEqual(languages, ['en-US', 'en-US', 'zh-HK', 'fr-FR', 'en-US']);
  assert.deepEqual(posterRequests, ['en,null', 'en,null', 'zh,en,null', 'fr,en,null', 'en,null']);
  assert.deepEqual(await mediaStore.findCatalog('series', { tmdb: '8888' }, Date.now()), []);
  assert.deepEqual(await mediaStore.findCatalog('movie', { tmdb: '8888' }, Date.now() + 16 * 60_000), []);
  const conflicted = await hub.resolvePlayableSources({ domain: 'movie', title: 'Other cut', providerIds: { tmdb: '78', imdb: 'tt999' } });
  assert.ok(!conflicted.some(item => item.slotId === mmSlot.slotId), 'A cache hit on one ID cannot override a conflicting ID');

  // Move metadata plugin to #1: Level-1 card title changes to metadata plugin, Level-2 playable target stays Home NAS!
  await hub.moveSlot(metaSlot.slotId, -1);
  await hub.moveSlot(metaSlot.slotId, -1);
  const reordered = await hub.browseMerged('movie', '', { nowMs });
  const bladeMetaTop = reordered.entries.find(e => e.providerIds.tmdb === '78')!;
  assert.equal(bladeMetaTop.title, 'Blade Runner (Official Metadata)');
  assert.equal(bladeMetaTop.cardSlotId, metaSlot.slotId);
  assert.equal(bladeMetaTop.targetSlotId, mmSlot.slotId);
  assert.equal(bladeMetaTop.playable, true);

  // Play from the external slot: reporting goes ONLY to that slot, ZERO reports to Home NAS!
  const jfDetail = await hub.details(jfMovie, undefined, jfSlot.slotId);
  assert.equal(jfDetail.slotId, jfSlot.slotId);
  const stream = await hub.prepare(jfMovie, 0, HOST_PLAYBACK_MIME_TYPES, false, { mediaSourceId: jfDetail.versionId, slotId: jfSlot.slotId });
  assert.equal(stream.slotId, jfSlot.slotId);
  await hub.update(stream.id, 'start', 10, false);
  await hub.update(stream.id, 'stop', 45, true);

  assert.deepEqual(jfPlaybackCalls, ['/Sessions/Playing', '/Sessions/Playing/Stopped']);
  assert.deepEqual(mmPlaybackCalls, []);

  // Disconnecting one slot logs it out without affecting remaining slots.
  const remaining = await hub.removeSlot(jfSlot.slotId);
  assert.ok(!(await mediaStore.findCatalog('movie', { tmdb: '78' }, Date.now())).some(row => row.slotId === jfSlot.slotId));
  assert.equal(jfLoggedOut, true);
  assert.equal(remaining.slots.length, 2);
  // One playable server plus one discovery catalog still has two list scopes.
  assert.equal((await hub.connectionOverview()).merged, true);
  await hub.selectSlot(metaSlot.slotId);
  await hub.writePreference('view_scope', 'single');
  const standalone = await hub.connectionOverview();
  assert.equal(standalone.activeSlotId, metaSlot.slotId);
  assert.equal(standalone.landing, 'discovery');
  assert.equal(standalone.merged, false);
  const before = personalReads;
  const isolated = await hub.browseMerged('movie', '', { discoverySlotId: metaSlot.slotId, nowMs });
  assert.deepEqual(isolated.entries.map(entry => entry.title), ['Hidden Gem', 'Blade Runner (Official Metadata)']);
  assert.ok(isolated.entries.every(entry => entry.metadataOnlyFallback && entry.cardSlotId === metaSlot.slotId));
  await assert.rejects(hub.browseMerged('movie', '', { discoverySlotId: mmSlot.slotId }), /unavailable/);
  await assert.rejects(hub.browseMerged('movie', '', { discoverySlotId: jfSlot.slotId }), /unavailable/);
  assert.equal(personalReads, before);
  assert.equal((await hub.resolveMergedEntry(isolated.entries[0]!)).targetSlotId, mmSlot.slotId);
  await hub.writePreference('view_scope', 'all');
  const combined = await hub.connectionOverview();
  assert.equal(combined.merged, true);
  assert.equal(combined.activeSlotId, mmSlot.slotId);
  assert.equal(combined.landing, 'home');
  await hub.selectSlot(mmSlot.slotId);
  await hub.writePreference('view_scope', 'single');
  assert.equal((await hub.connectionOverview()).merged, false);
  assert.equal((await hub.connectionOverview()).landing, 'home');
  await hub.signOut();
});

test('only the authorized edition restores a confirmed pair and no subtitle URLs enter storage', async () => {
  const storageBackend = createMemoryBackend();
  let label = 'English SDH', serial = 0;
  const plugin: SourcePlugin = {
    manifest: { id: 'subtitle-source', name: 'Movies', version: '1.0.0', slot: 'source', sourceCapabilities: ['playback'] },
    async connect(values) {
      return {
        serverId: 'film', serverName: 'Media', userId: String(values.address).slice(-1), playable: true, async signOut() {},
        async prepare(_, _position, _supported, _decoder, options) {
          return { id: String(++serial), url: 'https://movie.test/movie.mkv?api_key=temp', hasAudio: true,
            mediaSourceId: options?.mediaSourceId, audioIndices: [1], audioTracks: [{ index: 1 }],
            subtitleIndices: [2, 7], subtitleTracks: [{ index: 2, title: label }],
            externalSubtitles: [{ index: 7, format: 'sup', language: 'ja', isDefault: false, isForced: false,
              url: 'https://movie.test/track.sup?api_key=' + serial }], playMethod: 'DirectPlay', isHls: false,
            qualities: [], selectedQualityId: 'auto' };
        },
      };
    },
  };
  const hub = createLibraryHub([plugin], '1', { storageBackend });
  const account = (name: string) => hub.connectSlot({ pluginId: plugin.manifest.id, deviceId: 'test',
    values: { address: 'https://movie.test/' + name } });
  const a = await account('a'), b = await account('b');
  const open = async (slotId: string, version = 'one', item = 'movie') => (await hub.prepare(item, 0, [], true, {
    slotId, mediaSourceId: version, watchItem: { type: 'movie', duration: 30, played: false, providerIds: {} },
  })).id;
  const original = await open(a.slotId);
  const pair = { primary: 2, secondary: 7, primaryDelay: 100, secondaryDelay: -350,
    layout: { mode: 'auto' as const, lock: 'primary' as const, primaryMargin: 2, secondaryMargin: 4 } };
  assert.equal(await hub.subtitlePair(original), undefined);
  assert.deepEqual(await hub.subtitlePair(original, pair), pair);
  assert.deepEqual(await hub.subtitlePair(await open(a.slotId)), pair);
  assert.equal(await hub.subtitlePair(await open(b.slotId)), undefined);
  assert.equal(await hub.subtitlePair(await open(a.slotId, 'two')), undefined);
  assert.equal(await hub.subtitlePair(await open(a.slotId, 'one', 'other')), undefined);
  label = 'Commentary';
  assert.equal(await hub.subtitlePair(await open(a.slotId)), undefined);
  for (const key of await storageBackend.keys('')) {
    if (key.includes('subtitle-pair')) assert.doesNotMatch(key + await storageBackend.get(key), /temp|api_key|SDH|https?:/);
  }
  assert.equal(await hub.subtitlePair(original, { ...pair, secondary: 2 }), undefined);
  await hub.subtitlePair(original, null);
  assert.equal(await hub.subtitlePair(original), undefined);
  await hub.close();
});

test('opening a discovery card searches only missing accounts even with a visible playable edition', async () => {
  const reads: string[] = [];
  function source(name: string, playable: boolean, visible: boolean, imdb = 'tt91'): SourcePlugin {
    return {
      manifest: { id: 'source-' + name, name, version: '1.0.0', slot: 'source', entry: 'source.mjs',
        sourceCapabilities: playable ? ['catalog', 'playback'] : ['catalog', 'metadata'] },
      async connect() {
        return { serverId: name, serverName: name, playable,
          async browseMovies(search) {
            if (search) reads.push(name + '/' + search);
            return { entries: visible || search ? [{ id: name, title: name, overview: '', year: 2000, duration: 60,
              position: 0, providerIds: { tmdb: '91', imdb } }] : [], next: null };
          },
          async signOut() {},
        };
      },
    };
  }
  const plugins = [
    source('index', false, true), source('conflict', true, false, 'tt13'),
    source('first', true, false), source('second', true, true),
  ];
  const hub = createLibraryHub(plugins, '1.0.0');
  for (const { manifest } of plugins) await hub.connectSlot({ pluginId: manifest.id, values: {}, deviceId: 'player' });
  const page = await hub.browseMerged('movie');
  assert.deepEqual(reads, []);
  const card = page.entries[0]!;
  assert.equal(card.title, 'index');
  assert.equal(card.targetItemId, 'second');
  const resolved = await hub.resolveMergedEntry(card);
  assert.deepEqual(reads, ['conflict/index', 'first/index']);
  assert.equal(resolved.targetItemId, 'first');
  assert.deepEqual(resolved.playableSources.map(source => source.itemId), ['first', 'second']);
  assert.deepEqual(resolved.allSources.map(source => source.itemId), ['index', 'first', 'second']);
  await hub.signOut();
});

test('discovery retries only failed accounts, preserving confirmed identifiers, hits and empty replies', async t => {
  const reads: string[] = [];
  let unavailable = true, conflict = true;
  const work = { id: 'index', title: 'The lagoon', overview: 'Coast', position: 0, duration: 0, providerIds: { tmdb: '91' } };
  const source = (name: string): SourcePlugin => {
    const playable = name !== 'index';
    return {
      manifest: { id: 'source-' + name, name, version: '1.0.0', slot: 'source', entry: 'source.mjs',
        sourceCapabilities: playable ? ['catalog', 'playback'] : ['catalog', 'metadata'] },
      async connect() {
        return { serverId: name, serverName: name, playable, username: 'River',
          async catalogDetails() { reads.push('detail'); return work; },
          async browseMovies(search) {
            if (!playable) return { entries: [work], next: null };
            if (!search) return { entries: [], next: null };
            reads.push(name);
            if (name === 'empty') return { entries: [], next: null };
            if (name === 'first' && unavailable) throw new Error('request');
            return { entries: [{ ...work, id: name, providerIds: { tmdb: '91',
              imdb: name === 'first' && conflict ? 'tt01' : 'tt91' } }], next: null };
          },
          async signOut() {},
        };
      },
    };
  };
  const plugins = ['index', 'first', 'second', 'empty'].map(source);
  const hub = createLibraryHub(plugins, '1.0.0');
  t.after(() => hub.signOut());
  for (const { manifest } of plugins) await hub.connectSlot({ pluginId: manifest.id, values: {}, deviceId: 'player' });
  const [card] = (await hub.browseMerged('movie')).entries;
  assert.ok(card);
  const partial = await hub.resolveMergedEntry(card);
  assert.equal(partial.targetItemId, 'second');
  assert.equal(partial.providerIds.imdb, 'tt91');
  assert.deepEqual(partial.unavailableSources?.map(row => row.label), ['first · River']);
  assert.deepEqual(reads.splice(0), ['detail', 'first', 'second', 'empty']);
  const again = await hub.resolveMergedEntry(partial);
  assert.deepEqual(again.unavailableSources, partial.unavailableSources);
  assert.deepEqual(reads.splice(0), ['first']);
  unavailable = false;
  const different = await hub.resolveMergedEntry(again);
  assert.equal(different.unavailableSources, undefined);
  assert.deepEqual(different.playableSources.map(row => row.itemId), ['second']);
  assert.deepEqual(reads.splice(0), ['first']);
  conflict = false;
  const recovered = await hub.resolveMergedEntry(partial);
  assert.deepEqual(recovered.playableSources.map(row => row.itemId), ['first', 'second']);
  assert.equal(recovered.unavailableSources, undefined);
  assert.deepEqual(reads, ['first']);
});

test('superseded searches cannot populate discovery and account release cancels even uncooperative sources', async t => {
  const mediaStore = new ClientMediaStore(await libraryDatabase(t));
  const started = [Promise.withResolvers<AbortSignal>(), Promise.withResolvers<AbortSignal>()];
  const resume = Promise.withResolvers<void>();
  const plugin: SourcePlugin = {
    manifest: { id: 'cinema', name: 'Movies', version: '1', slot: 'source', sourceCapabilities: ['catalog', 'playback'] },
    async connect() {
      return { serverId: 's', serverName: 'Media', userId: 'viewer', playable: true, async signOut() {},
        async searchCatalog(_, query, signal) {
          assert.ok(signal);
          if (query.text !== 'new') {
            started[query.text === 'old' ? 0 : 1]!.resolve(signal);
            await resume.promise;
          }
          return { entries: [{ id: query.text, title: 'Film', kind: 'movie' as const, playable: true,
            overview: '', duration: 7200, position: 0, providerIds: { tmdb: query.text === 'new' ? '51' : '52' } }], next: null };
        } };
    },
  };
  const hub = createLibraryHub([plugin], '1', { mediaStore });
  t.after(() => hub.close());
  const { slotId } = await hub.connectSlot({ pluginId: 'cinema', deviceId: 'test', values: {} });
  const search = (text: string, signal?: AbortSignal) =>
    hub.searchCatalog(slotId, 'r', { text, offset: 0, limit: 10 }, signal);
  const controller = new AbortController();
  const old = assert.rejects(search('old', controller.signal), /superseded/);
  const first = await started[0]!.promise;
  const other = assert.rejects(search('other'), /forbidden/);
  const second = await started[1]!.promise;
  controller.abort(Error('superseded'));
  await old;
  assert.equal(first.aborted, true);
  assert.equal(second.aborted, false);
  await assert.rejects(search('ignored', controller.signal), /superseded/);
  assert.equal((await search('new')).entries[0]?.id, 'new');
  await hub.release();
  await other;
  assert.equal(second.aborted, true);
  resume.resolve();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual((await mediaStore.listCachedMedia('movie')).map(row => row.itemId), ['new']);
});

test('discovery reuses authorized identities across home, library and explicit search without retaining browsing data', async t => {
  const mediaStore = new ClientMediaStore(await libraryDatabase(t));
  const lookups: string[] = [];
  const movie = (id: string, tmdb: string) => ({ id, title: 'La laguna ' + id, kind: 'movie' as const, playable: true,
    providerIds: { tmdb, imdb: ' TT' + tmdb + ' ' }, overview: 'Private description', position: 17, duration: 100,
    favorite: true, posterUrl: 'https://image.test/signed', versionId: 'private-cut' });
  const plugin: SourcePlugin = {
    manifest: { id: 'cinema', name: 'Movies', version: '1', slot: 'source', sourceCapabilities: ['catalog', 'playback'] },
    async connect({ scope }) {
      return { serverId: 's', serverName: 'Media', userId: 'viewer', playable: true, catalogScope: String(scope), async signOut() {},
        async fetchPage() {
          return { entries: [movie('from-home', '81'), { ...movie('hidden', '82'), missing: true },
            { ...movie('restricted', '83'), playable: false }, { ...movie('episode', '84'), kind: 'episode' as const }], next: null };
        },
        async libraryPage() {
          return { entries: [{ ...movie('from-library', '81'), kind: 'series' as const, playable: false,
            episodeOrder: { kind: 'group' as const, id: 'dvd', debug: 'private' } }], next: null };
        },
        async searchCatalog(_, query) {
          return { entries: [query.text.trim() ? movie('from-search', '85') : movie('history', '86')], next: null };
        },
        async browseMovies(search, _offset, resume) {
          if (resume) return { entries: [movie('from-resume', '87'),
            { ...movie('next-episode', '88'), kind: 'episode' as const },
            { ...movie('locked-movie', '89'), playable: false },
            { ...movie('missing-movie', '90'), missing: true }], next: null };
          lookups.push(search);
          return { entries: [], next: null };
        } };
    },
  };
  const hub = createLibraryHub([plugin], '1', { mediaStore });
  t.after(() => hub.close());
  const connect = (scope: string, reauthenticateSlotId?: string) =>
    hub.connectSlot({ pluginId: plugin.manifest.id, deviceId: 'test', values: { scope }, reauthenticateSlotId });
  const { slotId } = await connect('family');
  assert.deepEqual((await hub.browse('', 0, true, slotId)).entries.map(row => row.id),
    ['from-resume', 'next-episode', 'locked-movie', 'missing-movie']);
  await hub.fetchPage(slotId, 'r', 'new', 0);
  await hub.libraryPage(slotId, 'r', { viewId: 'tv', tab: 'series', offset: 0, limit: 10 });
  for (const text of ['private search', ' ']) await hub.searchCatalog(slotId, 'r', { text, offset: 0, limit: 10 });
  const find = (domain: 'movie' | 'series', tmdb: string, imdb?: string) =>
    hub.resolvePlayableSources({ domain, title: 'The lagoon', providerIds: { tmdb, imdb } });
  assert.deepEqual((await find('movie', '81')).map(row => row.itemId), ['from-home']);
  assert.deepEqual((await find('series', '81')).map(row => [row.itemId, row.episodeOrder]),
    [['from-library', { kind: 'group', id: 'dvd' }]]);
  assert.deepEqual((await find('movie', '85')).map(row => row.itemId), ['from-search']);
  assert.deepEqual((await find('movie', '87')).map(row => row.itemId), ['from-resume']);
  assert.deepEqual(lookups, []);
  const movies = await mediaStore.listCachedMedia('movie'), series = await mediaStore.listCachedMedia('series');
  assert.deepEqual(movies.map(row => row.itemId).sort(), ['from-home', 'from-resume', 'from-search']);
  assert.deepEqual(movies.find(row => row.itemId === 'from-home')?.providerIds, { tmdb: '81', imdb: 'tt81' });
  assert.deepEqual(series.map(row => row.payload), [{ catalogScope: 'family', episodeOrder: { kind: 'group', id: 'dvd' } }]);
  assert.doesNotMatch(JSON.stringify([movies, series]), /signed|private|favorite|position/i);
  assert.deepEqual(await find('movie', '81', 'tt92'), []);
  await connect('children', slotId);
  assert.deepEqual(await find('movie', '81'), []);
  assert.deepEqual(lookups, ['The lagoon', 'The lagoon']);
});

test('opening a merged edition checks its live identity and retires a reassigned movie or series from discovery', async t => {
  const mediaStore = new ClientMediaStore(await libraryDatabase(t));
  const item = { id: 'item', title: 'The lagoon', overview: '', year: 2011, duration: 90, position: 0,
    providerIds: { tmdb: '81', imdb: 'tt81' } };
  let imdb = 'TT81', reads = 0;
  const plugin: SourcePlugin = {
    manifest: { id: 'cinema', name: 'Movies', version: '1', slot: 'source', sourceCapabilities: ['catalog', 'playback'] },
    async connect({ label }) {
      const name = String(label);
      const browse = async (term: string) => ({ entries: term ? [] : [item], next: null });
      return { serverId: name, serverName: name, userId: 'viewer', playable: true, catalogScope: 'allowed-' + name,
        async signOut() {}, browseMovies: browse, browseSeries: browse,
        async details(id, version) {
          reads++;
          return { ...item, id, type: 'movie', providerIds: { ...item.providerIds, imdb }, versionId: version ?? 'main',
            chapters: [], versions: [] };
        },
        async seriesSeasons(id) {
          reads++;
          return { ...item, id, providerIds: { imdb }, seasons: [] };
        } };
    },
  };
  const hub = createLibraryHub([plugin], '1', { mediaStore });
  t.after(() => hub.close());
  for (const label of ['first', 'second']) await hub.connectSlot({ pluginId: plugin.manifest.id, deviceId: 'test', values: { label } });
  const [film] = (await hub.browseMerged('movie')).entries, [series] = (await hub.browseMerged('series')).entries;
  assert.ok(film && series);
  const [primary, alternate] = film.playableSources;
  assert.ok(primary && alternate);
  const { slotId } = alternate;
  const choice = videoSelection(film, slotId, item.id), show = videoSelection(series, slotId, item.id);
  assert.ok(choice && show);
  assert.throws(() => videoSelection(film, slotId, 'absent'), /configuration-changed/);
  for (const invalid of [show, { ...choice, catalogScope: undefined }, { ...choice, catalogScope: 'other' }, { ...choice, pluginId: 'other' },
    { ...choice, slotId: primary.slotId }, { ...choice, itemId: 'other' }]) {
    await assert.rejects(hub.details(item.id, 'cut', slotId, false, invalid), /configuration-changed/);
  }
  assert.equal(reads, 0);
  const openMovie = () => hub.details(item.id, 'cut', slotId, false, choice);
  const stale = await hub.resolvePlayableSources({ ...film, playableSources: [primary, { ...alternate, catalogScope: 'other' }] });
  assert.deepEqual(stale.map(row => row.slotId), [primary.slotId]);
  const openSeries = () => hub.seriesSeasons(item.id, slotId, show);
  assert.equal((await openMovie()).versionId, 'cut');
  assert.equal((await openSeries()).id, item.id);
  imdb = 'tt999';
  await assert.rejects(openMovie(), /configuration-changed/);
  await assert.rejects(openSeries(), /configuration-changed/);
  for (const domain of ['movie', 'series'] as const) {
    const matches = await hub.resolvePlayableSources({ domain, title: item.title, providerIds: item.providerIds });
    assert.deepEqual(matches.map(row => row.slotId), [primary.slotId]);
  }
});

test('abandoning a shelf, detail or discovery lookup cancels only its own reads and never indexes late pages', async t => {
  const mediaStore = new ClientMediaStore(await libraryDatabase(t));
  const ready = Promise.withResolvers<void>(), finish = Promise.withResolvers<void>();
  const signals: AbortSignal[] = [];
  const row = { id: 'late', title: 'Harbour', providerIds: { tmdb: '51' }, duration: 0, position: 0, overview: '' };
  async function hold(signal?: AbortSignal) {
    assert.ok(signal);
    signals.push(signal);
    if (signals.length === 14) ready.resolve();
    await finish.promise;
    return { entries: [row], next: null };
  }
  async function cards(signal?: AbortSignal) {
    await hold(signal);
    return { entries: [{ ...row, kind: 'movie' as const, playable: true }], next: null };
  }
  const plugin: SourcePlugin = {
    manifest: { id: 'source-paged', name: 'Paged', version: '1', slot: 'source', sourceCapabilities: ['catalog', 'playback'] },
    async connect() {
      return { serverId: 's', serverName: 'Cinema', userId: 'viewer', playable: true, async signOut() {},
        async browseMovies(term, _offset, _resume, _locale, _order, signal) {
          if (term === 'fresh') return { entries: [{ ...row, id: 'current' }], next: null };
          return hold(signal);
        },
        browseSeries: (_term, _offset, _locale, _order, signal) => hold(signal),
        async presentation(_options, signal) { await hold(signal); throw Error('late model'); },
        fetchPage: (_revision, _section, _offset, _order, _descending, signal) => cards(signal),
        libraryPage: (_revision, _query, signal) => cards(signal),
        async libraryFilters(_revision, _scope, signal) { await hold(signal); return {}; },
        async details(id, version, _spoilers, signal) {
          await hold(signal);
          return { ...row, id, type: 'movie', versionId: version ?? 'main', chapters: [], versions: [] };
        },
        async seriesSeasons(id, signal) { await hold(signal); return { ...row, id, seasons: [] }; },
        async seasonEpisodes(_id, _season, _language, signal) { await hold(signal); return []; },
        async nextUp(_offset, signal) { await hold(signal); return { entries: [], next: null }; },
        async missingEpisodes(_id, _query, signal) { await hold(signal); return { entries: [], next: null }; },
        async videoExtras(_id, _kind, _offset, _filter, signal) { await hold(signal); return { entries: [], next: null }; },
        async matchCatalog(_domain, _ids, offset, signal) {
          if (!offset) return { entries: [{ ...row, id: 'partial' }], next: 1, total: 2 };
          return { ...await hold(signal), total: 2 };
        } };
    },
  };
  const hub = createLibraryHub([plugin], '1', { mediaStore });
  t.after(() => hub.close());
  const { slotId } = await hub.connectSlot({ pluginId: plugin.manifest.id, deviceId: 'tv', values: {} });
  const owner = new AbortController(), { signal } = owner;
  const query = { domain: 'movie' as const, title: row.title, providerIds: row.providerIds };
  const pending = [
    hub.browse('old', 0, false, slotId, signal), hub.browseSeries('old', 0, slotId, signal),
    hub.browseMerged('movie', 'old', {}, signal), hub.resolvePlayableSources(query, signal),
    hub.details('movie', 'main', slotId, false, undefined, signal), hub.seriesSeasons('show', slotId, undefined, signal),
    hub.seasonEpisodes('show', 'season', slotId, signal), hub.videoExtras(slotId, 'person', 'filmography', 0, 'series', signal),
    hub.nextUp(0, slotId, signal),
    hub.presentation(slotId, { television: false }, false, signal),
    hub.fetchPage(slotId, 'model', 'resume', 0, undefined, undefined, signal),
    hub.libraryPage(slotId, 'model', { viewId: 'film', tab: 'movies', offset: 0, limit: 48 }, signal),
    hub.libraryFilters(slotId, 'model', { viewId: 'film', tab: 'movies' }, signal),
    hub.missingEpisodes(slotId, 'show', { offset: 0, includeSpecials: false, includeUnaired: false }, signal),
  ].map(task => assert.rejects(task, /superseded/));
  await ready.promise;
  owner.abort(Error('superseded'));
  await Promise.all(pending);
  assert.ok(signals.every(request => request.aborted));
  await assert.rejects(hub.browseMerged('series', 'old', {}, signal), /superseded/);
  await assert.rejects(hub.details('movie', 'main', slotId, false, undefined, signal), /superseded/);
  assert.equal(signals.length, 14);
  await hub.browseMerged('movie', 'fresh');
  finish.resolve();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual((await mediaStore.listCachedMedia('movie')).map(item => item.itemId), ['current']);
  assert.deepEqual(await mediaStore.listCachedMedia('series'), []);
});

test('title-only discovery completes every source page before caching verified movies and series', async t => {
  const mediaStore = new ClientMediaStore(await libraryDatabase(t));
  const reads: string[] = [];
  let fault = '';
  async function browse(domain: string, search: string, offset: number) {
    assert.equal(search, 'Harbour');
    reads.push(domain + '/' + offset);
    const row = { id: 'z-first', title: search, providerIds: { tmdb: '51' }, duration: 0, position: 0, overview: 'Private' };
    if (offset === 0) return { entries: [
      { ...row, id: 'unrelated', providerIds: { imdb: 'tt9' } },
      { ...row, id: 'conflict', providerIds: { tmdb: '51', imdb: 'tt9' } },
      ...(domain === 'movie' ? [row] : []),
    ], next: 4, total: 8 };
    if (offset === 4) return { entries: [], next: 7, total: 8 };
    assert.equal(offset, 7);
    if (fault === 'offline') throw new Error('request');
    const result = { ...row, id: fault === 'repeat' ? 'conflict' : 'a-second', providerIds: { imdb: 'tt51' },
      episodeOrder: { kind: 'dvd' as const } };
    return { entries: [result], next: fault === 'stuck' ? 7 : null,
      total: fault === 'changed' ? 9 : fault === 'lost' ? undefined : 8 };
  }
  const plugin: SourcePlugin = {
    manifest: { id: 'source-paged', name: 'Paged', version: '1', slot: 'source', sourceCapabilities: ['catalog', 'playback'] },
    async connect() {
      return { serverId: 'home', serverName: 'Home', userId: 'viewer', playable: true, async signOut() {},
        browseMovies: (title, offset) => browse('movie', title, offset),
        browseSeries: (title, offset) => browse('series', title, offset) };
    },
  };
  const hub = createLibraryHub([plugin], '1', { mediaStore });
  t.after(() => hub.close());
  await hub.connectSlot({ pluginId: plugin.manifest.id, deviceId: 'desk', values: {} });
  const find = (domain: 'movie' | 'series') =>
    hub.resolvePlayableSources({ domain, title: 'Harbour', providerIds: { tmdb: '51', imdb: 'tt51' } });
  for (fault of ['offline', 'repeat', 'stuck', 'changed', 'lost']) {
    assert.deepEqual(await find('movie'), [], fault);
    assert.deepEqual(await mediaStore.listCachedMedia('movie'), [], fault);
    assert.deepEqual(reads.splice(0), ['movie/0', 'movie/4', 'movie/7']);
  }
  fault = '';
  const movies = await find('movie');
  assert.deepEqual(movies.map(row => [row.itemId, row.episodeOrder]), [['z-first', undefined], ['a-second', undefined]]);
  const series = await find('series');
  assert.deepEqual(series.map(row => [row.itemId, row.episodeOrder]), [['a-second', { kind: 'dvd' }]]);
  assert.deepEqual((await mediaStore.listCachedMedia('movie')).map(row => row.itemId).sort(), ['a-second', 'z-first']);
  assert.deepEqual(await find('movie'), movies);
  // A later home row has no information about edition order.
  const [first] = movies;
  assert.ok(first);
  const identity = { itemId: first.itemId, title: 'Harbour', providerIds: { tmdb: '51' } };
  await mediaStore.rememberCatalog(first.slotId, 'movie', [identity], Date.now(), 60_000);
  assert.deepEqual(await find('movie'), movies);
  assert.deepEqual(await find('series'), series);
  assert.deepEqual(reads, ['movie/0', 'movie/4', 'movie/7', 'series/0', 'series/4', 'series/7']);
  const updated = { ...identity, providerIds: { tmdb: '99' } };
  await mediaStore.rememberCatalog(first.slotId, 'movie', [updated], Date.now(), 60_000);
  assert.deepEqual((await mediaStore.listCachedMedia('movie')).find(row => row.itemId === first.itemId)?.payload, {});
  await hub.signOut();
  assert.deepEqual(await mediaStore.listCachedMedia('movie'), []);
  assert.deepEqual(await mediaStore.listCachedMedia('series'), []);
});

test('a localized discovery title resolves by provider ID, caching only a complete verified set of alternatives', async t => {
  const mediaStore = new ClientMediaStore(await libraryDatabase(t));
  const calls: number[] = [];
  let fault = 'offline';
  const plugin: SourcePlugin = {
    manifest: { id: 'source-identities', name: 'Private catalog', version: '1.0.0', slot: 'source', sourceCapabilities: ['catalog', 'playback'] },
    async connect() {
      return { serverId: 'home', serverName: 'Home', userId: 'viewer', playable: true, async signOut() {},
        async browseSeries() { throw new Error('The discovery title must not be sent'); },
        async matchCatalog(domain, ids, offset) {
          assert.equal(domain, 'series');
          assert.deepEqual(ids, { tvdb: '81', imdb: 'tt81' });
          calls.push(offset);
          if (!offset) return { entries: [{ id: 'z-first', title: 'La laguna', providerIds: { tvdb: '81' },
            episodeOrder: { kind: 'group', id: 'coast' } }], next: 1, total: fault === 'short' ? 3 : 2 };
          if (fault === 'offline') throw new Error('request');
          return { entries: [{ id: fault === 'repeated' ? 'z-first' : 'a-second', title: 'El lago',
            providerIds: { tvdb: '81', imdb: fault === 'conflict' ? 'tt82' : 'tt81' }, episodeOrder: { kind: 'dvd' } }],
            next: fault === 'loop' ? 1 : null, total: fault === 'short' ? 3 : 2 };
        } };
    },
  };
  const hub = createLibraryHub([plugin], '1', { mediaStore });
  await hub.connectSlot({ pluginId: plugin.manifest.id, deviceId: 'player', values: {} });
  const lookup = () => hub.resolvePlayableSources({ domain: 'series', title: 'The lagoon', providerIds: { tvdb: '81', imdb: 'TT81' } });
  for (fault of ['offline', 'conflict', 'repeated', 'loop', 'short']) {
    assert.deepEqual(await lookup(), [], fault);
    assert.deepEqual(await mediaStore.listCachedMedia('series'), [], fault);
  }
  fault = '';
  const resolved = await lookup();
  assert.deepEqual(resolved.map(row => [row.itemId, row.episodeOrder]), [
    ['z-first', { kind: 'group', id: 'coast' }], ['a-second', { kind: 'dvd' }],
  ]);
  assert.deepEqual(await lookup(), resolved);
  assert.deepEqual(calls, [0, 1, 0, 1, 0, 1, 0, 1, 0, 1, 0, 1]);
  await hub.signOut();
});

test('a discovery lookup preserves only the episode layout across cache hits, updates and late pages', async t => {
  const db = await libraryDatabase(t);
  const mediaStore = new ClientMediaStore(db);
  const group = { kind: 'group' as const, id: 'alternate' };
  const reads: string[] = [];
  const plugin: SourcePlugin = {
    manifest: { id: 'source-layout', name: 'Shows', version: '1.0.0', slot: 'source', sourceCapabilities: ['catalog', 'playback'] },
    async connect() {
      return { serverId: 's', serverName: 'Media', userId: 'a', playable: true, async signOut() {},
        async browseSeries(search) {
          reads.push(search);
          const episodeOrder = { ...group, debug: 'private' };
          return { entries: [{ id: 'first', title: 'Season', overview: 'description', providerIds: { tvdb: '81' },
            episodeOrder, duration: 0, position: 0, posterUrl: 'https://image.test/signed' }], next: null };
        } };
    },
  };
  const hub = createLibraryHub([plugin], '1', { mediaStore });
  const { slotId } = await hub.connectSlot({ pluginId: plugin.manifest.id, deviceId: 'test', values: {} });
  const query = { domain: 'series' as const, title: 'Season', providerIds: { tvdb: '81' } };
  const fresh = await hub.resolvePlayableSources(query);
  assert.deepEqual(fresh[0]?.episodeOrder, group);
  assert.deepEqual(await hub.resolvePlayableSources(query), fresh);
  const reopened = new ClientMediaStore(db);
  const [stored] = await reopened.listCachedMedia('series');
  assert.deepEqual(stored?.payload, { episodeOrder: group });
  const identity = { itemId: 'first', title: 'Season', providerIds: query.providerIds };
  const now = Date.now() + 1;
  await reopened.upsertCachedMedia({ ...stored!, cachedAt: now, payload: { unrelated: 'kept', episodeOrder: group } });
  await reopened.rememberCatalog(slotId, 'series', [{ ...identity, episodeOrder: { kind: 'dvd' } }], now + 2, 60_000);
  await reopened.rememberCatalog(slotId, 'series', [{ ...identity, episodeOrder: group }], now + 1, 60_000);
  assert.deepEqual((await hub.resolvePlayableSources(query))[0]?.episodeOrder, { kind: 'dvd' });
  await reopened.rememberCatalog(slotId, 'series', [identity], now + 3, 60_000);
  assert.equal((await hub.resolvePlayableSources(query))[0]?.episodeOrder, undefined);
  assert.deepEqual((await reopened.listCachedMedia('series'))[0]?.payload, { unrelated: 'kept' });
  assert.deepEqual(reads, ['Season']);
  await hub.signOut();
});

test('a failed local index write cannot hide an online catalog or bypass cancellation', async t => {
  const mediaStore = new ClientMediaStore(await libraryDatabase(t));
  const movie = { id: 'm', title: 'Winter', providerIds: { tmdb: '81' }, overview: '', position: 0, duration: 90 };
  const plugin: SourcePlugin = {
    manifest: { id: 'cinema', name: 'Movies', version: '1', slot: 'source', sourceCapabilities: ['catalog', 'playback'] },
    async connect() {
      return { serverId: 'films', serverName: 'Films', userId: 'viewer', playable: true, async signOut() {},
        async browseMovies() { return { entries: [movie], next: null, total: 1 }; } };
    },
  };
  const hub = createLibraryHub([plugin], '1', { mediaStore });
  t.after(() => hub.close());
  const { slotId } = await hub.connectSlot({ pluginId: 'cinema', deviceId: 'test', values: {} });
  const owner = new AbortController();
  let writes = 0;
  t.mock.method(mediaStore, 'rememberCatalog', async () => {
    if (++writes === 2) owner.abort(new Error('left page'));
    throw new Error('disk full');
  });
  assert.deepEqual((await hub.browse('', 0, false, slotId)).entries, [movie]);
  await assert.rejects(hub.browse('', 0, false, slotId, owner.signal), /left page/);
  assert.equal(writes, 2);
  assert.deepEqual(await mediaStore.listCachedMedia('movie'), []);
});

test('movie pages cannot turn inaccessible records into playback targets when merging accounts', async t => {
  const mediaStore = new ClientMediaStore(await libraryDatabase(t));
  const plugin: SourcePlugin = {
    manifest: { id: 'cinema', name: 'Movies', version: '1', slot: 'source', sourceCapabilities: ['catalog', 'playback'] },
    async connect({ label }) {
      const name = String(label);
      const entry = { id: name, title: name, providerIds: { tmdb: '81' }, overview: '', position: 0, duration: 90 };
      return { serverId: name, serverName: name, userId: 'viewer', playable: true, playbackAllowed: name !== 'readonly',
        async signOut() {},
        async browseMovies(_, offset) {
          if (offset) return { entries: [{ ...entry, id: 'allowed', title: 'Allowed', playable: true }], next: null, total: 4 };
          if (name === 'limited') return { entries: [
            { ...entry, kind: 'movie', playable: false }, { ...entry, id: 'missing', missing: true },
            { ...entry, id: 'episode', kind: 'episode', playable: true },
          ], next: 3, total: 4 };
          return { entries: [{ ...entry, kind: 'movie', playable: name !== 'readonly' }], next: null };
        },
        async browseSeries() {
          return { entries: [{ ...entry, kind: 'series', playable: false }], next: null };
        } };
    },
  };
  const hub = createLibraryHub([plugin], '1', { mediaStore });
  t.after(() => hub.close());
  const connect = (label: string) => hub.connectSlot({ pluginId: plugin.manifest.id, deviceId: 'test', values: { label } });
  const limited = await connect('limited');
  await connect('readonly');
  await connect('other');
  assert.deepEqual(await hub.browse('', 0, false, limited.slotId), { entries: [], next: 3, total: 4 });
  const first = await hub.browseMerged('movie');
  assert.deepEqual(first.warnings, []);
  assert.equal(first.entries.length, 1);
  assert.ok(first.cursor);
  const selected = await hub.resolveMergedEntry(first.entries[0]!);
  assert.equal(selected.targetItemId, 'other');
  assert.deepEqual(selected.playableSources.map(row => row.itemId), ['other']);
  assert.deepEqual(selected.allSources.filter(row => row.restricted).map(row => row.itemId), ['readonly']);
  const next = await hub.browseMerged('movie', '', { cursor: first.cursor });
  assert.deepEqual(next.entries[0]!.playableSources.map(row => row.itemId).sort(), ['allowed', 'other']);
  assert.deepEqual((await mediaStore.listCachedMedia('movie')).map(row => row.itemId).sort(), ['allowed', 'other']);
  const shows = await hub.browseMerged('series');
  assert.deepEqual(shows.entries[0]!.playableSources.map(row => row.itemId).sort(), ['limited', 'other']);
});

test('a malformed catalog page cannot pollute discovery or prevent retrying only the failed source', async t => {
  const mediaStore = new ClientMediaStore(await libraryDatabase(t));
  const calls: string[] = [];
  let fault = 'cursor';
  const plugin: SourcePlugin = {
    manifest: { id: 'cinema', name: 'Movies', version: '1', slot: 'source', sourceCapabilities: ['catalog', 'playback'] },
    async connect({ label }) {
      const name = String(label);
      return { serverId: name, serverName: name, userId: 'viewer', playable: true, async signOut() {},
        async browseMovies(_, offset) {
          calls.push(name + '/' + offset);
          const id = !offset ? name : fault || 'last';
          const entry = { id, title: offset && fault === 'title' ? ' ' : id, year: 2001, overview: '',
            providerIds: { tmdb: offset ? '3' : name === 'a' ? '1' : '2' }, position: 0, duration: 90 };
          if (offset && fault === 'overlap') return { entries: [entry, { ...entry, id: 'extra' }], next: offset + 1 };
          return { entries: offset && fault === 'duplicate' ? [entry, { ...entry, providerIds: { tmdb: '4' } }] : [entry],
            total: offset && fault === 'total' ? 20 : undefined,
            next: name === 'a' && (!offset || fault === 'cursor') ? 20 : null };
        } };
    },
  };
  const hub = createLibraryHub([plugin], '1', { mediaStore });
  t.after(() => hub.close());
  for (const label of ['a', 'b']) await hub.connectSlot({ pluginId: plugin.manifest.id, deviceId: 'test', values: { label } });
  const first = await hub.browseMerged('movie');
  assert.ok(first.cursor);
  let cursor = first.cursor;
  for (fault of ['cursor', 'title', 'duplicate', 'total', 'overlap']) {
    const page = await hub.browseMerged('movie', '', { cursor });
    assert.deepEqual(page.warnings, ['a']);
    assert.deepEqual(page.entries.map(row => row.title).sort(), ['a', 'b']);
    assert.deepEqual((await mediaStore.listCachedMedia('movie')).map(row => row.itemId).sort(), ['a', 'b']);
    assert.ok(page.retryCursor);
    cursor = structuredClone(page.retryCursor);
  }
  fault = '';
  const recovered = await hub.browseMerged('movie', '', { cursor });
  assert.deepEqual(recovered.warnings, []);
  assert.deepEqual(recovered.entries.map(row => row.title).sort(), ['a', 'b', 'last']);
  assert.deepEqual(calls.slice(2), Array(6).fill('a/20'));
});

test('merged windows page each plugin independently and reassess provider conflicts across page boundaries', async () => {
  const reads: Record<string, number[]> = {};
  const film = (id: string, tmdb: string, year: number, imdb?: string) => ({
    id, title: id, year, overview: '', duration: 60, position: 0, providerIds: { tmdb, imdb },
  });
  type Page = { entries: ReturnType<typeof film>[]; next: number | null };
  function source(name: string, playable: boolean, pages: Record<number, Page>): SourcePlugin {
    reads[name] = [];
    return {
      manifest: { id: 'source-' + name, name, version: '1.0.0', slot: 'source', entry: 'source.mjs',
        sourceCapabilities: playable ? ['catalog', 'playback'] : ['catalog', 'metadata'] },
      async connect() {
        return { serverId: name, serverName: name, playable,
          async browseMovies(_search, offset) {
            reads[name]!.push(offset);
            const page = pages[offset];
            if (!page) throw new Error('offline');
            return page;
          },
          async signOut() {},
        };
      },
    };
  }
  const guest: Record<number, Page> = { 0: { entries: [film('other', '40', 2010)], next: 7 } };
  const plugins = [
    source('discovery', false, {
      0: { entries: [film('translation', '14', 2001)], next: 20 },
      20: { entries: [film('another', '40', 2010)], next: null },
    }),
    source('home', true, {
      0: { entries: [film('archive', '55', 1990)], next: 100 },
      100: { entries: [film('playable', '14', 2001, 'tt123'), film('recent', '60', 2025)], next: 200 },
      200: { entries: [film('conflicting', '14', 1997, 'tt567')], next: null },
    }),
    source('guest', true, guest),
  ];
  const hub = createLibraryHub(plugins, '1.0.0');
  for (const { manifest } of plugins) await hub.connectSlot({ pluginId: manifest.id, values: {}, deviceId: 'player' });
  const first = await hub.browseMerged('movie');
  assert.ok(first.cursor);
  assert.equal(first.entries.find(item => item.title === 'translation')?.playable, false);
  const second = await hub.browseMerged('movie', '', { cursor: structuredClone(first.cursor) });
  assert.ok(second.cursor);
  assert.deepEqual(second.entries.map(item => [item.title, item.targetItemId]), [
    ['recent', 'recent'], ['another', 'other'], ['translation', 'playable'], ['archive', 'archive'],
  ]);
  const last = await hub.browseMerged('movie', '', { cursor: second.cursor });
  assert.equal(last.cursor, undefined);
  assert.equal(last.nextOffset, null);
  assert.equal(last.totalCountKnown, false);
  assert.deepEqual(last.warnings, ['guest']);
  const matches = last.entries.filter(item => item.providerIds.tmdb === '14');
  assert.equal(matches.length, 2);
  assert.deepEqual(matches.map(item => item.playableSources.length), [1, 1]);
  assert.deepEqual(reads, { discovery: [0, 20], home: [0, 100, 200], guest: [0, 7] });
  assert.ok(second.retryCursor && last.retryCursor);
  const offline = await hub.browseMerged('movie', '', { cursor: structuredClone(second.retryCursor) });
  assert.deepEqual(offline.warnings, ['guest']);
  assert.deepEqual(offline.entries, second.entries);
  assert.ok(offline.retryCursor);
  guest[7] = { entries: [film('recovered', '90', 2014)], next: 14 };
  const recovered = await hub.browseMerged('movie', '', { cursor: offline.retryCursor });
  assert.deepEqual(recovered.warnings, []);
  assert.equal(recovered.retryCursor, undefined);
  assert.equal(recovered.nextOffset, 14);
  assert.deepEqual(recovered.entries.map(entry => entry.title), ['recent', 'recovered', 'another', 'translation', 'archive']);
  assert.deepEqual(reads, { discovery: [0, 20], home: [0, 100, 200], guest: [0, 7, 7, 7] });
  guest[14] = { entries: [], next: null };
  const complete = await hub.browseMerged('movie', '', { cursor: recovered.cursor });
  assert.equal(complete.nextOffset, null);
  assert.deepEqual(complete.warnings, []);
  assert.equal(complete.entries.filter(entry => entry.providerIds.tmdb === '14').length, 2);
  assert.equal(complete.entries.filter(entry => entry.title === 'recovered').length, 1);
  assert.deepEqual(reads, { discovery: [0, 20], home: [0, 100, 200, 200], guest: [0, 7, 7, 7, 14] });
  const changed = await hub.browseMerged('movie', 'another query', { cursor: first.cursor });
  assert.deepEqual(changed.entries, first.entries);
  assert.deepEqual(reads, { discovery: [0, 20, 0], home: [0, 100, 200, 200, 0], guest: [0, 7, 7, 7, 14, 0] });

  // The guest failed after one page in the original window. A background
  // refresh must not visit its newly available second page without a user action.
  const refresh = structuredClone(last.loaded);
  const reopened = await hub.browseMerged('movie', '', { refresh });
  assert.ok(reopened.refreshing);
  const middle = await hub.browseMerged('movie', '', { refresh, cursor: reopened.cursor });
  assert.ok(middle.refreshing);
  const restored = await hub.browseMerged('movie', '', { refresh, cursor: middle.cursor });
  assert.equal(restored.refreshing, false);
  assert.deepEqual(restored.entries, last.entries);
  assert.equal(restored.nextOffset, 7);
  assert.deepEqual(reads.guest!.slice(6), [0]);
  assert.deepEqual(reads.home!.slice(5), [0, 100, 200]);
  const more = await hub.browseMerged('movie', '', { cursor: restored.cursor });
  assert.ok(more.entries.some(row => row.title === 'recovered'));
  assert.deepEqual(reads.guest!.slice(6), [0, 7]);
  const different = await hub.browseMerged('movie', 'another query', { refresh });
  assert.equal(different.refreshing, undefined);
  assert.deepEqual(different.entries, first.entries);
  await hub.signOut();
});

test('library hub seamlessly operates with an arbitrary third-party SourcePlugin without host code changes', async () => {
  const customPlugin: SourcePlugin = {
    manifest: {
      id: 'source-custom-demo',
      name: 'Custom Demo Source',
      version: '1.0.0',
      slot: 'source',
      entry: 'plugin.mjs',
      defaultEnabled: true,
      sourceCapabilities: ['catalog', 'metadata', 'search', 'playback'],
      uiSchema: {
        version: 1,
        sections: [{ id: 'auth', title: 'Auth', fields: [{ id: 'token', kind: 'secret', label: 'Token', required: true }] }],
      },
    },
    async connect(values, context) {
      await context.storage.set('connected', String(values.token ?? ''));
      return {
        serverId: 'custom-1',
        serverName: 'Custom Node',
        playable: true,
        async browseMovies() {
          return {
            entries: [{ id: 'c1', title: 'Custom Film', year: 2025, premiereDate: '2025-01-01', overview: '', duration: 60, position: 0 }],
            next: null,
          };
        },
        async signOut() {},
      };
    },
  };

  const hub = createLibraryHub([customPlugin], '0.1.0');
  const slot = await hub.connectSlot({ pluginId: 'source-custom-demo', values: { token: 'ok' }, deviceId: 'dev-1' });
  assert.equal(slot.pluginId, 'source-custom-demo');
  assert.equal(slot.playable, true);
  const page = await hub.browse('', 0, false, slot.slotId);
  assert.equal(page.entries[0]?.title, 'Custom Film');
  await hub.signOut();
});
