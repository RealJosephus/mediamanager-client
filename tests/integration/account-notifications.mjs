import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { createLibraryHub } from '../../packages/app-state/src/library.ts';
import { createRealtimeSockets } from '../../packages/app-state/src/realtime-sockets.ts';
import * as manager from '../../packages/plugins/source-mediamanager/catalog.mjs';
import * as jellyfin from '../../packages/plugins/source-jellyfin/catalog.mjs';
import * as emby from '../../packages/plugins/source-emby/catalog.mjs';
import managerManifest from '../../packages/plugins/source-mediamanager/manifest.json' with { type: 'json' };
import jellyfinManifest from '../../packages/plugins/source-jellyfin/manifest.json' with { type: 'json' };
import embyManifest from '../../packages/plugins/source-emby/manifest.json' with { type: 'json' };

const profiles = { mediamanager: [managerManifest, manager], jellyfin: [jellyfinManifest, jellyfin], emby: [embyManifest, emby] };

// The administrator edits an independent account through the normal form.
// The clients only see invalidations. They must read their own permissions.
export async function verifyAccountNotifications(kind, version, address, username, password, modify) {
  const sources = (kind === 'mediamanager' ? Object.values(profiles) : [profiles[kind]])
    .map(([manifest, module]) => ({ manifest, connect: module.connectSource, restore: module.restoreSource }));
  const logins = [], negotiations = [];
  const hub = createLibraryHub(sources, '1', { fetchSource: () => async (url, init) => {
    if (new URL(url).pathname.endsWith('/Users/AuthenticateByName')) logins.push(new URL(url).pathname);
    if (new URL(url).pathname.endsWith('/PlaybackInfo')) negotiations.push(new URL(url).pathname);
    return fetch(url, init);
  } });
  const slots = [], notices = [];
  const withdrawn = [];
  hub.subscribeCatalogRevoked(id => withdrawn.push(id));
  const sockets = createRealtimeSockets(notice => notices.push(notice));
  async function wait(description, predicate, timeout = 12000) {
    const end = Date.now() + timeout;
    while (!predicate() && Date.now() < end) await delay(25);
    assert.ok(predicate(), description + ': ' + JSON.stringify(notices.map(n => [n.type, n.slotId])));
  }
  try {
    for (const { manifest } of sources) {
      const slot = await hub.connectSlot({ pluginId: manifest.id, deviceId: randomUUID(), values: { address, username, password } });
      assert.equal(slot.capabilities.includes('declarativeAdmin'), false);
      slots.push(slot);
    }
    sockets.replace(hub.realtimeSlots());
    await wait('connected accounts', () => slots.every(slot => sockets.isConnected(slot.slotId)));
    async function change(input, admin, name, playback = true) {
      // Older Jellyfin releases announce a rename, but not a policy edit.
      // Exercise the real subscription clock only on those silent changes.
      const silent = kind === 'jellyfin' && Number(version.split('.')[0]) < 12 && typeof input !== 'string';
      const event = silent ? 'access-review' : 'configuration-changed';
      const previous = notices.length;
      await modify(input);
      const start = silent ? notices.length : previous;
      await wait('authenticated account change via ' + event, () => slots.every(({ slotId }) => notices.slice(start)
        .some(n => n.slotId === slotId && n.type === event)), silent ? 42_000 : 12_000);
      for (const { slotId } of slots) assert.equal(await hub.refreshAccess(slotId), true);
      sockets.replace(hub.realtimeSlots());
      const view = await hub.connectionOverview();
      assert.equal(view.slots.length, slots.length);
      assert.deepEqual(view.unavailable, []);
      for (const slot of view.slots) {
        assert.equal(slot.username, name);
        assert.equal(slot.capabilities.includes('declarativeAdmin'), admin);
        assert.equal(slot.playbackAllowed !== false, playback);
        assert.equal(slot.capabilities.includes('playback'), playback);
        const wire = hub.realtimeSlots().find(item => item.slotId === slot.slotId);
        assert.ok(wire);
        assert.equal(!!wire.adminFeeds, admin);
        if (admin) {
          const tasks = await hub.loadAdminView(slot.slotId, 'tasks');
          assert.equal(tasks.live?.topic, 'tasks');
          assert.ok(tasks.pages.length);
        } else await assert.rejects(hub.loadAdminView(slot.slotId), /forbidden/);
      }
    }
    await change(true, true, username);
    await change(username + ' East', true, username + ' East');
    await change(false, false, username + ' East');
    await change(username, false, username);
    const before = new Map();
    for (const { slotId } of slots) {
      const [movie] = (await hub.browse('', 0, false, slotId)).entries;
      assert.ok(movie?.id);
      before.set(slotId, movie);
    }
    await change({ playback: false }, false, username, false);
    for (const { slotId } of slots) {
      const { id, title } = before.get(slotId);
      const [movie] = (await hub.browse('', 0, false, slotId)).entries;
      assert.equal(movie?.id, id);
      assert.equal(movie.playable, false);
      const detail = await hub.details(id, undefined, slotId);
      assert.equal(detail.title, title);
      assert.equal(detail.playable, false);
      await assert.rejects(hub.prepare(id, 0, [], true, { slotId }), /forbidden/);
    }
    assert.deepEqual(negotiations, []);
    await change({ playback: true }, false, username);
    for (const { slotId } of slots) {
      const { id } = before.get(slotId);
      assert.equal((await hub.details(id, undefined, slotId)).playable, true);
    }
    const expected = slots.map(slot => slot.slotId).sort();
    for (const library of ['Series', null]) {
      withdrawn.length = 0;
      await change({ library }, false, username);
      assert.deepEqual(withdrawn.sort(), expected);
      for (const { slotId } of slots) {
        const { library: { views } } = await hub.presentation(slotId, { television: false });
        assert.ok(views.some(row => row.name === 'Series'));
        assert.equal(views.some(row => row.name === 'Movies'), !library);
        const films = await hub.browse('', 0, false, slotId);
        assert.equal(films.entries.some(row => row.id === before.get(slotId).id), !library);
      }
    }
    if (kind === 'mediamanager') {
      // Disabling an account revokes every token. An authenticated reconnect
      // cannot carry the notice that would remove the previous session.
      const previous = notices.length;
      await modify({ disabled: true });
      try {
        await wait('revoked accounts', () => slots.every(({ slotId }) =>
          !sockets.isConnected(slotId) && notices.slice(previous)
            .some(n => n.slotId === slotId && n.type === 'configuration-changed')));
        for (const { slotId } of slots) assert.equal(await hub.refreshAccess(slotId), true);
        sockets.replace(hub.realtimeSlots());
        assert.deepEqual(hub.realtimeSlots(), []);
        assert.deepEqual((await hub.connectionOverview()).slots, []);
      } finally { await modify({ disabled: false }); }
    }
    assert.equal(logins.length, slots.length);
    assert.equal(notices.filter(n => n.type === 'connected').length, slots.length);
    for (const notice of notices.filter(n => ['configuration-changed', 'access-review'].includes(n.type))) {
      assert.deepEqual(notice, { slotId: notice.slotId, type: notice.type });
    }
  } finally {
    await sockets.close();
    await hub.signOut();
    await hub.close();
  }
}
