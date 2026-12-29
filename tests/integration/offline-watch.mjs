import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import { DeviceMediaStore, deviceDownloads } from '../../packages/app-state/src/device-downloads.ts';
import { createLibraryHub } from '../../packages/app-state/src/library.ts';
import { downloadableEdition } from '../../packages/app-state/src/offline-editions.ts';
import * as jellyfin from '../../packages/plugins/source-jellyfin/catalog.mjs';
import * as manager from '../../packages/plugins/source-mediamanager/catalog.mjs';
import originManifest from '../../packages/plugins/source-jellyfin/manifest.json' with { type: 'json' };
import historyManifest from '../../packages/plugins/source-mediamanager/manifest.json' with { type: 'json' };
import { deviceFiles } from '../app-state/device-files.ts';
import { provisionFirstAccount } from './first-run.mjs';

export async function verifyOfflineHistory(t, { freshInstance, provision, address, movie, file }) {
  const history = await freshInstance(t);
  const destination = history.origin + '/media';
  const password = randomUUID(), username = 'History recipient', other = 'Other recipient';
  await provisionFirstAccount({ begin: manager.beginConnectionFlow, kind: 'mediamanager', address: destination, username, password });
  const token = await history.login(username, password);
  const created = await history.request('/Users/New', { method: 'POST', token, body: { Name: other, Password: password } });
  assert.equal(created.status, 200);
  const viewer = 'Local playback', secret = randomUUID();
  await provision('/Users/New', { Name: viewer, Password: secret });
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec(await readFile(new URL('../../packages/sqlite-engine/schema/schema.sql', import.meta.url), 'utf8'));
  const { files } = await deviceFiles(t);
  const playbackTime = Date.now();
  const store = new DeviceMediaStore({
    run(sql, params = []) { sqlite.prepare(sql).run(...params); },
    query: (sql, params = []) => sqlite.prepare(sql).all(...params),
  }, files, () => randomUUID().replaceAll('-', ''), () => playbackTime);
  const requests = [];
  const hub = createLibraryHub([
    { manifest: originManifest, connect: jellyfin.connectSource, restore: jellyfin.restoreSource },
    { manifest: historyManifest, connect: manager.connectSource, restore: manager.restoreSource },
  ], '1', { mediaStore: store, fetchSource: () => async (url, init) => {
    const target = new URL(url);
    requests.push({ origin: target.origin, path: target.pathname, method: init?.method ?? 'GET' });
    return fetch(url, init);
  } });
  const downloads = deviceDownloads(hub, store);
  const connect = (pluginId, address, username, password) =>
    hub.connectSlot({ pluginId, deviceId: randomUUID(), values: { address, username, password } });
  try {
    const origin = await connect(originManifest.id, address, viewer, secret);
    const selected = await connect(historyManifest.id, destination, username, password);
    const unselected = await connect(historyManifest.id, destination, other, password);
    assert.notEqual(origin.serverId, selected.serverId);
    await hub.setWatchSyncDestination(origin.slotId, selected.slotId);
    const detail = await hub.details(movie, undefined, origin.slotId);
    const item = downloadableEdition(detail);
    assert.equal(item?.providerIds?.imdb, 'tt0000510');
    await downloads.start(item);
    const saved = await downloads.open(item);
    assert.deepEqual(await readFile(saved.file), await readFile(file));
    const originRequests = () => requests.filter(row => row.origin === new URL(address).origin);
    assert.equal(originRequests().filter(row => row.path.endsWith('/Download')).length, 1);
    const before = originRequests().length;
    await downloads.position(saved.item, 19, 60, false, true);
    await hub.flushWatchQueue();
    assert.equal(originRequests().length, before, 'A saved file cannot negotiate or report a stream to its origin');
    const page = await hub.listWatchStates(detail);
    assert.equal(page.next, null);
    assert.equal(page.entries.length, 1);
    const [entry] = page.entries;
    assert.deepEqual([entry.originServerId, entry.originProfileId, entry.originItemId, entry.editionKey],
      [origin.serverId, origin.userId, movie, detail.versionId]);
    assert.deepEqual([entry.playback.positionSeconds, entry.playback.durationSeconds, entry.playback.played], [19, 60, false]);
    assert.equal(entry.playback.updatedAt, playbackTime);
    assert.deepEqual(await hub.listWatchStates({ ...detail, slotId: unselected.slotId }), { entries: [], next: null });
    await downloads.position(saved.item, 59, 60, true);
    await hub.flushWatchQueue();
    const completed = (await hub.listWatchStates(detail)).entries[0].playback;
    assert.equal(completed.updatedAt, playbackTime);
    assert.ok(completed.eventId > entry.playback.eventId);
    assert.deepEqual([completed.positionSeconds, completed.played], [60, true]);
    await downloads.position(saved.item, 25, 60, false);
    const readDetail = () => hub.details(movie, undefined, origin.slotId);
    assert.equal((await readDetail()).position, 25);
    for (const played of [true, false]) {
      await hub.setPlayed(origin.slotId, movie, played);
      const marked = await readDetail();
      assert.equal(marked.played, played);
      assert.equal(marked.position, 0);
      assert.equal((await downloads.open(item)).item.position, 0);
    }
    await hub.flushWatchQueue();
    assert.equal((await store.pendingWatchEvents(selected.slotId)).length, 0);
    assert.equal(requests.filter(row => row.method === 'POST' && row.path.endsWith('/ExternalWatchHistory')).length, 2);
    assert.ok(!originRequests().some(row => /\/PlaybackInfo$|\/Sessions\/Playing|\/ExternalWatchHistory/.test(row.path)));
  } finally {
    await hub.close();
    await store.downloads.close();
    sqlite.close();
  }
  await history.reopen();
  for (const account of [username, other]) {
    const result = await history.request('/Users/Me/ExternalWatchHistory?Domain=movie&imdb=tt0000510',
      { token: await history.login(account, password) });
    assert.equal(result.status, 200);
    assert.deepEqual(result.body.Items.map(row => [row.playback.positionSeconds, row.playback.played]),
      account === username ? [[60, true]] : []);
  }
}
