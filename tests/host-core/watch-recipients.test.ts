import assert from 'node:assert/strict';
import test from 'node:test';
import { librarySourceCapabilities } from '../../packages/app-state/src/index.ts';
import { createLibraryHub } from '../../packages/app-state/src/library.ts';
import { buildDiscoveredSourcePlugins, type RawDiscoveredPlugin } from '../../packages/host-core/src/index.ts';
import type { SourceSession } from '../../packages/plugin-sdk/src/index.ts';
import { ClientMediaStore } from '../../packages/sqlite-engine/src/index.ts';
import { tvCapabilities } from '../../apps/tv/plugin-capabilities.ts';
import { libraryDatabase } from '../sqlite/library-database.ts';

test('host support for watch routing cannot turn a guest or an undeclared account into a receiver', async t => {
  const mediaStore = new ClientMediaStore(await libraryDatabase(t));
  const readOnly = new Set(['read-only']);
  function session(device: string): SourceSession {
    return {
      userId: device, serverId: device === 'viewer' ? 'origin' : 'target', serverName: 'Library',
      accountKind: device === 'guest' ? 'anonymous' : device === 'administrator' ? 'admin-api-key'
        : device === 'unverified' ? undefined : 'user',
      playable: device !== 'administrator',
      async listCrossSourceWatchStates() { return { entries: [], next: null }; },
      ...!readOnly.has(device) && { async ingestCrossSourceWatchEvents() { return { accepted: 0 }; } },
      async signOut() {},
    };
  }
  const raw = ['reader', 'receiver'].map<RawDiscoveredPlugin>(id => ({
    manifest: { id, slot: 'source', entry: 'index.mjs', name: id, version: '1.0.0',
      requiredHostCapabilities: ['crossSourceSyncHub'],
      sourceCapabilities: id === 'receiver' ? ['playback', 'crossSourceSyncHub'] : ['playback'] },
    async loadModule() {
      return {
        async connectSource(_values, { deviceId }) { return session(deviceId); },
        async restoreSource({ deviceId }) { return session(deviceId); },
      };
    },
  }));
  assert.deepEqual(buildDiscoveredSourcePlugins(raw, { availableHostCapabilities: new Set() }), []);
  const plugins = buildDiscoveredSourcePlugins(raw, { availableHostCapabilities: librarySourceCapabilities(new Set()) });
  const tv = buildDiscoveredSourcePlugins(raw, { availableHostCapabilities: tvCapabilities('source') });
  assert.deepEqual(plugins.map(p => p.manifest.id), ['receiver', 'reader']);
  assert.deepEqual(tv.map(p => p.manifest.id), plugins.map(p => p.manifest.id));
  const hub = createLibraryHub(plugins, '1', { mediaStore });
  const connect = (deviceId: string, pluginId = 'receiver') => hub.connectSlot({ pluginId, deviceId, values: {} });
  const viewer = await connect('viewer', 'reader');
  const guest = await connect('guest');
  assert.equal(guest.userId, undefined);
  for (const denied of [guest, await connect('read-only'), await connect('unverified'), await connect('administrator')]) {
    assert.ok(!denied.capabilities.includes('crossSourceSyncHub'));
    await assert.rejects(hub.setWatchSyncDestination(viewer.slotId, denied.slotId), /forbidden/);
  }
  assert.deepEqual(await hub.watchSyncDestinations(), []);
  const one = await connect('first');
  const route = async (library: typeof hub) => (await library.watchSyncDestinations()).find(row => row.originSlotId === viewer.slotId);
  assert.equal((await route(hub))?.targetSlotId, one.slotId);
  await assert.rejects(hub.setWatchSyncDestination(guest.slotId, one.slotId), /forbidden/);
  await assert.rejects(hub.setWatchSyncDestination(one.slotId, viewer.slotId), /forbidden/);
  const two = await connect('second');
  assert.equal((await route(hub))?.targetSlotId, null);
  await hub.setWatchSyncDestination(viewer.slotId, one.slotId);
  assert.equal((await route(hub))?.targetSlotId, one.slotId);
  await hub.close();
  readOnly.add('first');
  const restored = createLibraryHub(tv, '1', { mediaStore });
  await restored.restorePersistedState();
  const next = await route(restored);
  assert.deepEqual(next?.candidates.map(item => item.slotId), [two.slotId]);
  assert.equal(next?.targetSlotId, null, 'losing access must not redirect a saved route to someone else');
  const overview = await restored.connectionOverview();
  const reopened = overview.slots.find(item => item.slotId === guest.slotId);
  assert.ok(reopened && !overview.unavailable.includes(guest.slotId));
  assert.equal(reopened.userId, undefined);
  assert.ok(!reopened.capabilities.includes('crossSourceSyncHub'));
  await assert.rejects(restored.setWatchSyncDestination(viewer.slotId, guest.slotId), /forbidden/);
  await restored.close();
});
