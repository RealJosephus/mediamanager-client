import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createConnectionSlot } from '../../packages/host-core/src/index.ts';
import {
  applyMigrations, ClientMediaStore, SCHEMA_VERSION, selectWebSqliteVfs,
  type SqlExecutor, type SqlRow, type SqlValue,
} from '../../packages/sqlite-engine/src/index.ts';

function nodeSqliteAdapter(db: DatabaseSync): SqlExecutor {
  return {
    exec(sql) { db.exec(sql); },
    query(sql, params: readonly SqlValue[] = []) {
      const stmt = db.prepare(sql);
      return stmt.all(...params) as SqlRow[];
    },
    run(sql, params: readonly SqlValue[] = []) {
      const stmt = db.prepare(sql);
      stmt.run(...params);
    },
  };
}

async function loadSchemaScripts() {
  const read = (name: string) => readFile(fileURLToPath(new URL(`../../packages/sqlite-engine/schema/${name}`, import.meta.url)), 'utf8');
  const [initial, v1, v2] = await Promise.all([
    read('headset-layout.sql'),
    read('001-vertical-cubemap.sql'),
    read('002-multi-source-store.sql'),
  ]);
  return { initial, v1, v2 };
}

test('selects OPFSCoopSyncVFS on secure contexts with sync handles and falls back to IDBBatchAtomicVFS on plain HTTP', () => {
  assert.deepEqual(
    selectWebSqliteVfs({ isSecureContext: true, hasOpfsSyncAccessHandle: true }),
    { vfs: 'OPFSCoopSyncVFS', multiTabLocks: true },
  );
  assert.deepEqual(
    selectWebSqliteVfs({ isSecureContext: false, hasOpfsSyncAccessHandle: true }),
    { vfs: 'IDBBatchAtomicVFS', multiTabLocks: false },
  );
  assert.deepEqual(
    selectWebSqliteVfs({ isSecureContext: true, hasOpfsSyncAccessHandle: false }),
    { vfs: 'IDBBatchAtomicVFS', multiTabLocks: false },
  );
});

test('applies shared SQLite schema migrations and persists connections, scoped plugin storage, cache and watch progress', async t => {
  const raw = new DatabaseSync(':memory:');
  t.after(() => raw.close());
  const db = nodeSqliteAdapter(raw);
  const scripts = await loadSchemaScripts();

  assert.equal(await applyMigrations(db, scripts), SCHEMA_VERSION);
  // Re-applying migrations on an already-upgraded database is a no-op.
  assert.equal(await applyMigrations(db, scripts), SCHEMA_VERSION);

  let clock = 1000;
  const store = new ClientMediaStore(db, () => clock);

  const mm = createConnectionSlot({
    slotId: 'mm-home', pluginId: 'source-mediamanager', serverKind: 'mediamanager',
    serverId: 'srv-1', serverName: 'Home', address: 'https://mm.local', userId: '1'.repeat(32),
    username: 'viewer', deviceId: 'dev-1', playable: true,
  });
  const jf = createConnectionSlot({
    slotId: 'jf-friend', pluginId: 'source-jellyfin', serverKind: 'jellyfin',
    serverId: 'srv-2', serverName: 'Friend', address: 'https://jf.local', userId: '2'.repeat(32),
    username: 'guest', deviceId: 'dev-2', playable: true,
  });
  await store.upsertConnectionSlot(jf, 2);
  await store.upsertConnectionSlot(mm, 1);
  const slots = await store.listConnectionSlots();
  assert.deepEqual(slots.map(s => [s.slotId, s.priorityRank, s.externalProxyEnabled]), [
    ['mm-home', 1, false],
    ['jf-friend', 2, false],
  ]);

  // Scoped storage isolates credentials per (pluginId, instanceSlotId).
  const storageA = store.scopedPluginStorage('source-jellyfin', 'jf-friend');
  const storageB = store.scopedPluginStorage('source-jellyfin', 'jf-other');
  await storageA.set('token', 'tok-friend');
  await storageB.set('token', 'tok-other');
  assert.equal(await storageA.get('token'), 'tok-friend');
  assert.equal(await storageB.get('token'), 'tok-other');
  assert.deepEqual(await storageA.listKeys(), ['token']);

  // Independent watch progress per MediaSourceId with timestamp-ordered idempotent offline replay.
  await store.upsertWatchProgress({
    slotId: 'mm-home', itemId: 'm1', mediaSourceId: 'cut-a',
    positionSeconds: 45, durationSeconds: 120, played: false, synced: false, updatedAt: 2000,
  });
  await store.upsertWatchProgress({
    slotId: 'mm-home', itemId: 'm1', mediaSourceId: 'cut-b',
    positionSeconds: 90, durationSeconds: 140, played: false, synced: true, updatedAt: 2100,
  });
  // Stale replay with older timestamp must not clobber newer progress.
  await store.upsertWatchProgress({
    slotId: 'mm-home', itemId: 'm1', mediaSourceId: 'cut-a',
    positionSeconds: 12, durationSeconds: 120, played: false, synced: true, updatedAt: 1500,
  });
  const cutA = await store.getWatchProgress('mm-home', 'm1', 'cut-a');
  const cutB = await store.getWatchProgress('mm-home', 'm1', 'cut-b');
  assert.equal(cutA?.positionSeconds, 45);
  assert.equal(cutA?.synced, false);
  assert.equal(cutB?.positionSeconds, 90);
  assert.deepEqual((await store.listUnsyncedWatchProgress()).map(r => r.mediaSourceId), ['cut-a']);

  // Marking synced up to an older timestamp leaves newer edits unsynced; up to 2000 clears the queue.
  await store.markWatchProgressSynced('mm-home', 'm1', 'cut-a', 1999);
  assert.equal((await store.listUnsyncedWatchProgress()).length, 1);
  await store.markWatchProgressSynced('mm-home', 'm1', 'cut-a', 2000);
  assert.equal((await store.listUnsyncedWatchProgress()).length, 0);

  // Cached catalog entries sort by newest episode aired / premiere date descending.
  await store.upsertCachedMedia({
    slotId: 'mm-home', domain: 'series', itemId: 's1', title: 'Old Show',
    premiereDate: '2020-01-01', latestEpisodeAiredAt: '2026-12-01',
    providerIds: { tmdb: '10' }, payload: { id: 's1' }, cachedAt: clock, ttlMs: 3600_000,
  });
  await store.upsertCachedMedia({
    slotId: 'mm-home', domain: 'series', itemId: 's2', title: 'Newer Premiere',
    premiereDate: '2026-01-01', latestEpisodeAiredAt: '2026-05-01',
    providerIds: { tmdb: '20' }, payload: { id: 's2' }, cachedAt: clock, ttlMs: 3600_000,
  });
  const cachedSeries = await store.listCachedMedia('series');
  assert.deepEqual(cachedSeries.map(c => c.itemId), ['s1', 's2']);

  // Deleting a connection slot cleans up its cached catalog and watch progress.
  await store.deleteConnectionSlot('mm-home');
  assert.equal(await store.getWatchProgress('mm-home', 'm1', 'cut-a'), null);
  assert.deepEqual(await store.listCachedMedia('series'), []);
});
