import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import { createLibraryHub } from '../../packages/app-state/src/library.ts';
import { ClientMediaStore } from '../../packages/sqlite-engine/src/index.ts';
import * as manager from '../../packages/plugins/source-mediamanager/catalog.mjs';
import * as jellyfin from '../../packages/plugins/source-jellyfin/catalog.mjs';
import * as emby from '../../packages/plugins/source-emby/catalog.mjs';
import managerManifest from '../../packages/plugins/source-mediamanager/manifest.json' with { type: 'json' };
import jellyfinManifest from '../../packages/plugins/source-jellyfin/manifest.json' with { type: 'json' };
import embyManifest from '../../packages/plugins/source-emby/manifest.json' with { type: 'json' };

export async function verifyCatalogLookup({ provision, address, movie, title, imdb }) {
  const plugins = [[managerManifest, manager], [jellyfinManifest, jellyfin], [embyManifest, emby]]
    .map(([manifest, module]) => ({ manifest, connect: module.connectSource, restore: module.restoreSource }));
  const db = new DatabaseSync(':memory:');
  db.exec(await readFile(new URL('../../packages/sqlite-engine/schema/schema.sql', import.meta.url), 'utf8'));
  const requests = [];
  const open = () => createLibraryHub(plugins, '1', {
    mediaStore: new ClientMediaStore({
      run(sql, params = []) { db.prepare(sql).run(...params); },
      query: (sql, params = []) => db.prepare(sql).all(...params),
    }),
    fetchSource: (_, plugin) => async (input, init) => {
      const { pathname, searchParams } = new URL(input);
      if (pathname.endsWith('/Items/ByProviderIds') || searchParams.has('SearchTerm')) {
        requests.push([plugin, searchParams.get('imdb'), searchParams.get('SearchTerm'), searchParams.get('StartIndex')]);
      }
      return fetch(input, init);
    },
  });
  let hub = open();
  const query = { domain: 'movie', title, providerIds: { imdb: imdb.toUpperCase() } };
  const lookup = () => hub.resolvePlayableSources(query);
  const accounts = [], slots = [];
  try {
    for (const { manifest } of plugins) {
      const username = 'Movie lookup ' + manifest.id, password = randomUUID();
      const user = await (await provision('/Users/New', { Name: username, Password: password })).json();
      assert.notEqual(user.Policy.IsAdministrator, true);
      accounts.push(user);
      slots.push(await hub.connectSlot({ pluginId: manifest.id, deviceId: randomUUID(), values: { address, username, password } }));
    }
    const matches = await lookup();
    assert.deepEqual(matches.map(row => [row.slotId, row.itemId, row.title]), slots.map(slot => [slot.slotId, movie, title]));
    assert.deepEqual(requests.splice(0).sort(), [
      [managerManifest.id, imdb, null, '0'],
      [jellyfinManifest.id, null, title, '0'],
      [embyManifest.id, null, title, '0'],
    ].sort());
    for (const choice of matches) {
      const item = await hub.details(movie, undefined, choice.slotId, false, { ...choice, ...query });
      assert.deepEqual([item.slotId, item.id, item.title, item.providerIds.imdb], [choice.slotId, movie, title, imdb]);
    }
    const [first, second, third] = slots;
    await hub.moveSlot(second.slotId, -1);
    await hub.close();
    hub = open();
    await hub.restorePersistedState();
    const order = async () => (await lookup()).map(row => row.slotId);
    assert.deepEqual(await order(), [second.slotId, first.slotId, third.slotId]);
    assert.deepEqual(requests, [], 'reopening uses only the saved identities for these accounts');
    const viewer = accounts[1];
    async function allowPlayback(enabled) {
      await provision('/Users/' + viewer.Id + '/Policy', { ...viewer.Policy, EnableMediaPlayback: enabled });
      assert.equal(await hub.refreshAccess(second.slotId), true);
    }
    await allowPlayback(false);
    assert.deepEqual(await order(), [first.slotId, third.slotId]);
    await allowPlayback(true);
    assert.deepEqual(await order(), [second.slotId, first.slotId, third.slotId]);
    await hub.removeSlot(second.slotId);
    assert.deepEqual(await order(), [first.slotId, third.slotId]);
    assert.ok(requests.every(([plugin]) => plugin === jellyfinManifest.id));
  } finally {
    try { await hub.signOut(); } finally { await hub.close(); db.close(); }
  }
}
