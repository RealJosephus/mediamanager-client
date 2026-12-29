import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { offlineProgress } from '../../apps/tv/offline-progress.ts';
import { DeviceMediaStore, deviceDownloads } from '../../packages/app-state/src/device-downloads.ts';
import { createLibraryHub } from '../../packages/app-state/src/library.ts';
import { createConnectionSlot } from '../../packages/host-core/src/index.ts';
import type { SqlRow } from '../../packages/sqlite-engine/src/index.ts';
import { deviceFiles } from '../app-state/device-files.ts';

const item = { slotId: 'private', itemId: 'feature', versionId: 'file', mediaSourceId: 'festival-cut',
  title: 'The lake', edition: 'Festival cut', duration: 60, position: 32, type: 'movie' as const, chapters: [] };
const paused = { time: 32, duration: 60, paused: true, ended: false };

test('TV cold open resumes a paused seek from the confirmed frame of the exact offline edition', async t => {
  const { files } = await deviceFiles(t);
  const db = new DatabaseSync(':memory:');
  db.exec(await readFile(new URL('../../packages/sqlite-engine/schema/schema.sql', import.meta.url), 'utf8'));
  const store = new DeviceMediaStore({
    run(sql, params = []) { db.prepare(sql).run(...params); },
    query: (sql, params = []) => db.prepare(sql).all(...params) as SqlRow[],
  }, files, () => crypto.randomUUID().replaceAll('-', ''));
  await store.upsertConnectionSlot(createConnectionSlot({ slotId: item.slotId, pluginId: 'fixture', serverId: 'library',
    serverName: 'Cinema', userId: 'alice', deviceId: 'tv', capabilities: ['playback', 'offlineDownload'] }));
  const hub = createLibraryHub([{
    manifest: { id: 'fixture', name: 'Test', version: '1.0.0', slot: 'source', entry: 'source.mjs',
      sourceCapabilities: ['playback', 'offlineDownload'] },
    async connect() { throw Error('No sign-in'); },
    async restore() { throw Error('No network'); },
  }], '1', { mediaStore: store });
  t.after(async () => { await hub.close(); await store.downloads.close(); db.close(); });
  await hub.restorePersistedState();
  const other = { ...item, versionId: 'other-file', mediaSourceId: 'other-cut', position: 7 };
  for (const cut of [item, other]) await store.downloads.start(cut, async () =>
    new Response('test', { headers: { 'Content-Type': 'video/mp4', 'Content-Length': '4' } }), cut);
  const downloads = deviceDownloads(hub, store);
  const opened = await downloads.open(item);
  const progress = offlineProgress(opened, downloads);
  progress.observe(paused);
  progress.observe({ ...paused, buffering: true, time: 0 });
  assert.equal((await downloads.open(item)).item.position, 32);
  progress.observe({ ...paused, time: 12.25 });
  progress.observe({ ...paused, timeAvailable: false, time: 0 });
  // No back action, resume or manual flush before opening a second time.
  assert.equal((await downloads.open(item)).item.position, 12.25);
  assert.equal((await downloads.open(other)).item.position, 7);
  const saved = await store.getWatchProgress(item.slotId, item.itemId, item.mediaSourceId);
  assert.equal(saved?.positionSeconds, 12.25);
  assert.equal(saved?.synced, false);
  assert.equal(await store.getWatchProgress(item.slotId, item.itemId, item.versionId), null);
});

test('TV suspension preserves the last usable clock and sends no positions after revocation', async () => {
  let time = 0, active = true;
  const writes: unknown[] = [];
  const opened = { item: { ...item, playbackRevision: 'v1' }, file: 'file:///saved', current: () => active };
  const progress = offlineProgress(opened, { async position(key, ...args) {
    assert.equal(key, opened.item);
    writes.push(args);
  } }, () => time);
  const playing = { ...paused, paused: false };
  progress.observe(playing);
  time += 1200;
  progress.observe({ ...playing, time: 33.2 });
  progress.observe({ ...playing, time: NaN });
  progress.observe({ ...playing, time: 0, buffering: true });
  await progress.save(false);
  progress.observe({ ...paused, time: 33.2 });
  progress.observe({ ...paused, time: 33.2 });
  assert.deepEqual(writes, [[32, 60, false, false], [33.2, 60, false, true], [33.2, 60, false, true]]);
  active = false;
  assert.equal(progress.observe({ ...paused, ended: true }), 'revoked');
  await progress.save(false);
  assert.equal(writes.length, 3);
});

test('a TV EOF keeps the measured duration even when the decoder drops its last timestamp', async () => {
  const opened = { item: { ...item, playbackRevision: 'v2' }, file: 'file:///saved', current: () => true };
  const writes: unknown[] = [];
  const progress = offlineProgress(opened, { async position(_key, ...args) { writes.push(args); } });
  progress.observe({ ...paused, duration: 70 });
  assert.equal(progress.observe({ ...paused, time: 0, duration: 0, timeAvailable: false, ended: true }), 'ended');
  assert.equal(await progress.save(true), true);
  assert.deepEqual(writes.at(-1), [70, 70, true, true]);
});
