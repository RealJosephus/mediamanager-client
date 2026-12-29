import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createConnectionSlot } from '../../packages/host-core/src/index.ts';
import {
  ClientMediaStore, initializeSchema, playbackPluginStorage, selectWebSqliteVfs,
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

function loadSchema() {
  return readFile(fileURLToPath(new URL('../../packages/sqlite-engine/schema/schema.sql', import.meta.url)), 'utf8');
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

test('connection aliases survive reopening the current schema', async t => {
  const raw = new DatabaseSync(':memory:');
  t.after(() => raw.close());
  const db = nodeSqliteAdapter(raw);
  const schema = await loadSchema();
  await initializeSchema(db, schema);
  db.exec(`INSERT INTO connection_slot
    (slot_id, plugin_id, server_id, server_name, device_id, playable, is_api_key_admin)
    VALUES ('cinema', 'source', 'same', 'Original', 'device', 1, 0)`);
  const store = new ClientMediaStore(db);
  const [before] = await store.listConnectionSlots();
  assert.equal(before!.serverName, 'Original');
  assert.equal(await store.setConnectionName('cinema', 'Cinema', 'Original'), true);
  await initializeSchema(db, schema);
  assert.deepEqual(await store.listConnectionSlots(), [{ ...before, serverName: 'Cinema', reportedServerName: 'Original' }]);
  await store.deleteConnectionSlot('cinema');
  assert.equal(await store.setConnectionName('cinema', 'Late write'), false);
  assert.deepEqual(await store.listConnectionSlots(), []);
});

test('discovery mirror renewal either commits the whole account or leaves the old endpoint and keys intact', async t => {
  const raw = new DatabaseSync(':memory:');
  t.after(() => raw.close());
  const db = nodeSqliteAdapter(raw);
  await initializeSchema(db, await loadSchema());
  const owner = new ClientMediaStore(db), other = new ClientMediaStore(db);
  const slot = createConnectionSlot({ slotId: 'movies', pluginId: 'search', serverId: 'provider', address: 'https://old.example/',
    serverName: 'Movies', username: 'Initial', deviceId: 'desk', capabilities: ['catalog', 'metadata'] });
  await owner.upsertConnectionSlot(slot, 3);
  const storage = other.scopedPluginStorage(slot.pluginId, slot.slotId);
  await storage.set('token', 'old');
  await storage.set('language', 'en');
  await other.setConnectionName(slot.slotId, 'My collection', 'Movies');
  const [before] = await other.listConnectionSlots();
  const next = { address: 'https://new.example/', username: 'New', capabilities: ['catalog', 'metadata', 'search'] as const,
    credentials: { token: 'new', settings: 'new-endpoint' } };
  raw.exec(`CREATE TRIGGER reject_update BEFORE INSERT ON plugin_storage WHEN NEW.storage_key = 'settings'
    BEGIN SELECT RAISE(ABORT, 'settings failed'); END;`);
  await assert.rejects(owner.confirmConnection(slot, next), /settings failed/);
  assert.deepEqual(await other.listConnectionSlots(), [before]);
  assert.equal(await storage.get('token'), 'old');
  assert.equal(await storage.get('settings'), null);
  raw.exec('DROP TRIGGER reject_update');
  assert.equal(await owner.confirmConnection(slot, next), true);
  assert.deepEqual(await other.listConnectionSlots(), [{ ...before, loginRevision: 1, address: next.address, username: next.username,
    capabilities: next.capabilities }]);
  assert.equal(await storage.get('token'), 'new');
  assert.equal(await storage.get('settings'), 'new-endpoint');
  assert.equal(await storage.get('language'), 'en');
  assert.equal(await owner.confirmConnection(slot, { ...next, credentials: { token: 'stale' } }), false);
  assert.equal(await storage.get('token'), 'new');
  await other.deleteConnectionSlot(slot.slotId);
  assert.equal(await owner.confirmConnection({ ...slot, address: next.address }, next), false);
  assert.deepEqual(await storage.listKeys(), []);
  assert.deepEqual(await other.listConnectionSlots(), []);
});

test('a durable plugin disable revokes existing source and effect scopes before slot removal', async t => {
  const raw = new DatabaseSync(':memory:');
  t.after(() => raw.close());
  const db = nodeSqliteAdapter(raw);
  await initializeSchema(db, await loadSchema());
  const owner = new ClientMediaStore(db), other = new ClientMediaStore(db);
  const slot = createConnectionSlot({ slotId: 'viewer', pluginId: 'source-fixture', serverId: 'one',
    serverName: 'Cinema', userId: 'viewer', username: 'Initial', deviceId: 'living-room', capabilities: ['playback'] });
  await owner.upsertConnectionSlot(slot);
  const source = owner.scopedPluginStorage(slot.pluginId, slot.slotId, true);
  const effect = playbackPluginStorage(owner, 'effect-fixture', slot.slotId);
  const local = playbackPluginStorage(owner, 'effect-fixture', 'local');
  await source.set('session', 'original');
  await effect.set('offset', '1');
  await local.set('offset', '2');
  const denied = async (storage: typeof source, key: string) => {
    assert.equal(await storage.get(key), null);
    assert.deepEqual(await storage.listKeys(), []);
    await storage.set(key, 'late');
    await storage.delete(key);
  };
  await other.setPluginEnabled('effect-fixture', false);
  await denied(effect, 'offset');
  assert.equal(await owner.linkPlaybackPlugin('effect-fixture', slot.slotId), false);
  assert.equal(await source.get('session'), 'original');
  await other.resetPluginPreference('effect-fixture');
  assert.equal(await effect.get('offset'), '1');
  await other.setPluginEnabled(slot.pluginId, false);
  await denied(source, 'session');
  await denied(effect, 'offset');
  assert.equal(await owner.linkPlaybackPlugin('other-effect', slot.slotId), false);
  assert.equal(await local.get('offset'), '2');
  assert.equal(await owner.confirmConnection(slot, false), false);
  assert.equal(await owner.confirmConnection(slot, { ...slot, credentials: { session: 'renewed' } }), false);
  assert.equal(await owner.confirmConnection({ ...slot, username: 'Stale' }, true), false);
  await assert.rejects(owner.upsertConnectionSlot({ ...slot, slotId: 'new' }), /forbidden/);
  await assert.rejects(owner.upsertConnectionSlot({ ...slot, username: 'Stale' }), /forbidden/);
  assert.deepEqual((await owner.listConnectionSlots()).map(row => row.username), ['Initial']);
  await other.setPluginEnabled(slot.pluginId, true);
  assert.equal(await source.get('session'), 'original');
  assert.equal(await effect.get('offset'), '1');
  assert.equal(await owner.confirmConnection({ ...slot, username: 'Current' }, true), true);
  assert.equal((await owner.listConnectionSlots('enabled'))[0]!.username, 'Current');
});

test('initializes the shared SQLite schema and persists connections, scoped plugin storage, cache and watch progress', async t => {
  const raw = new DatabaseSync(':memory:');
  t.after(() => raw.close());
  const db = nodeSqliteAdapter(raw);
  const schema = await loadSchema();

  await initializeSchema(db, schema);
  // Initializing on an existing database is idempotent.
  await initializeSchema(db, schema);

  let clock = 1000;
  const store = new ClientMediaStore(db, () => clock);

  const slotA = createConnectionSlot({
    slotId: 'slot-home', pluginId: 'source-plugin-a',
    serverId: 'srv-1', serverName: 'Home', address: 'https://home.local', userId: '1'.repeat(32),
    username: 'viewer', deviceId: 'dev-1', capabilities: ['catalog', 'playback', 'crossSourceSyncHub'],
  });
  const slotB = createConnectionSlot({
    slotId: 'slot-remote', pluginId: 'source-plugin-b',
    serverId: 'srv-2', serverName: 'Remote', address: 'https://remote.local', userId: '2'.repeat(32),
    username: 'guest', deviceId: 'dev-2', capabilities: ['catalog', 'playback'],
  });
  await store.upsertConnectionSlot(slotB, 2);
  await store.upsertConnectionSlot(slotA, 1);
  const slots = await store.listConnectionSlots();
  assert.deepEqual(slots.map(s => [s.slotId, s.priorityRank, s.playable, s.capabilities]), [
    ['slot-home', 1, true, ['catalog', 'playback', 'crossSourceSyncHub']],
    ['slot-remote', 2, true, ['catalog', 'playback']],
  ]);
  await store.swapConnectionPriorities(slotA.slotId, slotB.slotId);
  assert.deepEqual((await store.listConnectionSlots()).map(slot => slot.slotId), [slotB.slotId, slotA.slotId]);
  await store.setPluginEnabled(slotB.pluginId, false);
  assert.deepEqual((await store.listConnectionSlots('enabled')).map(slot => slot.slotId), [slotA.slotId]);
  assert.equal((await store.listConnectionSlots()).length, 2);
  await store.resetPluginPreference(slotB.pluginId);
  assert.deepEqual(await store.listConnectionSlots('enabled'), await store.listConnectionSlots());
  await store.setActiveSlot(slotA.slotId);
  assert.equal(await store.activeSlot(), slotA.slotId);
  await store.writePreference('preferred_slot', slotA.slotId);
  await store.writePreference('admin_theme', 'light');
  await store.writePreference('view_scope', 'all');
  assert.equal(await store.readPreference('preferred_slot'), slotA.slotId);
  assert.equal(await new ClientMediaStore(db).readPreference('admin_theme'), 'light');
  await assert.rejects(store.readPreference('active_slot' as never));
  await assert.rejects(store.writePreference('__proto__' as never, 'dark'));
  await assert.rejects(store.writePreference('admin_theme', 'sepia'));
  await assert.rejects(store.writePreference('preferred_slot', 'no-such-slot'));
  await store.writePreference('admin_theme', null);
  assert.equal(await store.readPreference('admin_theme'), null);

  // 5D i18n and UI polarity preferences validate allowed tokens and reject malformed inputs.
  await store.writePreference('ui_locale', 'zh-TW');
  await store.writePreference('format_locale', 'en-GB');
  await store.writePreference('hour_cycle', 'h23');
  await store.writePreference('metadata_locale', 'ja-JP');
  await store.writePreference('audio_language_pref', 'jpn');
  await store.writePreference('subtitle_language_pref', 'zh-Hant');
  await store.writePreference('subtitle_mode', 'Smart');
  await store.writePreference('collator_locale', 'zh-u-co-pinyin');
  await store.writePreference('cjk_glyph_variant', 'zh-HK');
  await store.writePreference('settings_theme', 'light');
  await store.writePreference('spoiler_blur_synopsis', 'true');
  await store.writePreference('discovery_order', 'week');
  await store.writePreference('video_shelf_order', 'date-added');
  await store.writePreference('episode_shelf_order', 'release');
  await store.writePreference('show_source_badges', 'false');
  await assert.rejects(store.writePreference('show_source_badges', 'off'));
  assert.equal(await store.readPreference('discovery_order'), 'week');
  assert.equal(await store.readPreference('video_shelf_order'), 'date-added');
  assert.equal(await store.readPreference('episode_shelf_order'), 'release');
  assert.equal(await new ClientMediaStore(db).readPreference('show_source_badges'), 'false');
  assert.equal(await store.readPreference('ui_locale'), 'zh-TW');
  assert.equal(await store.readPreference('cjk_glyph_variant'), 'zh-HK');
  assert.equal(await store.readPreference('hour_cycle'), 'h23');
  await assert.rejects(store.writePreference('ui_locale', 'bad tag with spaces'));
  await assert.rejects(store.writePreference('cjk_glyph_variant', 'fr-FR' as never));
  await assert.rejects(store.writePreference('hour_cycle', '24h' as never));
  await store.setPluginEnabled(slotB.pluginId, false);
  await store.setPluginEnabled(slotB.pluginId, true, true);
  assert.deepEqual(await store.listPluginEnabledStates(), new Map([[slotB.pluginId, false]]));
  const disabled = playbackPluginStorage(store, 'sample-effect', slotB.slotId);
  await assert.rejects(disabled.set('token', 'rejected'), /closed/);
  assert.deepEqual(await store.scopedPluginStorage('sample-effect', slotB.slotId).listKeys(), []);
  await store.setPluginEnabled(slotB.pluginId, true);
  assert.deepEqual(await store.listPluginEnabledStates(), new Map([[slotB.pluginId, true]]));
  await assert.rejects(disabled.get('token'), /closed/);

  // Scoped storage isolates plugin settings and credentials per (pluginId, instanceSlotId).
  const storageA = store.scopedPluginStorage('source-plugin-b', 'slot-remote');
  const storageB = store.scopedPluginStorage('source-plugin-b', 'slot-other');
  const adjacentPlugin = store.scopedPluginStorage('source-plugin-b', 'slot-home');
  await storageA.set('token', 'tok-friend');
  await storageB.set('token', 'tok-other');
  await adjacentPlugin.set('token', 'separate-scope');
  assert.equal(await storageA.get('token'), 'tok-friend');
  assert.equal(await storageB.get('token'), 'tok-other');
  assert.deepEqual(await storageA.listKeys(), ['token']);

  const effects = playbackPluginStorage(store, 'sample-effect', 'slot-home');
  const sibling = playbackPluginStorage(store, 'sample-effect', 'slot-remote');
  const local = playbackPluginStorage(store, 'sample-effect', 'local');
  await effects.set('token', 'secret');
  await sibling.set('token', 'remote');
  await local.set('token', 'local');
  assert.equal(await playbackPluginStorage(store, 'sample-effect', 'slot-home').get('token'), 'secret');
  assert.equal(await store.linkPlaybackPlugin(slotA.pluginId, 'slot-home'), false);

  // Independent watch progress per MediaSourceId with timestamp-ordered idempotent offline replay.
  await store.upsertWatchProgress({
    slotId: 'slot-home', itemId: 'm1', mediaSourceId: 'cut-a',
    positionSeconds: 45, durationSeconds: 120, played: false, synced: false, updatedAt: 2000,
  });
  await store.upsertWatchProgress({
    slotId: 'slot-home', itemId: 'm1', mediaSourceId: 'cut-b',
    positionSeconds: 90, durationSeconds: 140, played: false, synced: true, updatedAt: 2100,
  });
  // Stale replay with older timestamp must not clobber newer progress.
  await store.upsertWatchProgress({
    slotId: 'slot-home', itemId: 'm1', mediaSourceId: 'cut-a',
    positionSeconds: 12, durationSeconds: 120, played: false, synced: true, updatedAt: 1500,
  });
  const cutA = await store.getWatchProgress('slot-home', 'm1', 'cut-a');
  const cutB = await store.getWatchProgress('slot-home', 'm1', 'cut-b');
  assert.equal(cutA?.positionSeconds, 45);
  assert.equal(cutA?.synced, false);
  assert.equal(cutB?.positionSeconds, 90);
  assert.deepEqual((await store.listUnsyncedWatchProgress()).map(r => r.mediaSourceId), ['cut-a']);

  // An old origin response cannot acknowledge a new checkpoint in the same clock tick.
  assert.ok(cutA);
  const secondWindow = new ClientMediaStore(db);
  const revision = await secondWindow.upsertWatchProgress({ ...cutA, positionSeconds: 49 });
  assert.ok(revision && revision > cutA.revision);
  await store.markWatchProgressSynced('slot-home', 'm1', 'cut-a', cutA.revision);
  assert.equal((await store.listUnsyncedWatchProgress()).length, 1);
  await store.markWatchProgressSynced('slot-home', 'm1', 'cut-a', revision);
  assert.equal((await store.listUnsyncedWatchProgress()).length, 0);

  // Cached catalog entries sort by newest episode aired / premiere date descending.
  await store.upsertCachedMedia({
    slotId: 'slot-home', domain: 'series', itemId: 's1', title: 'Old Show',
    premiereDate: '2020-01-01', latestEpisodeAiredAt: '2026-12-01',
    providerIds: { tmdb: '10' }, payload: { id: 's1' }, cachedAt: clock, ttlMs: 3600_000,
  });
  await store.upsertCachedMedia({
    slotId: 'slot-home', domain: 'series', itemId: 's2', title: 'Newer Premiere',
    premiereDate: '2026-01-01', latestEpisodeAiredAt: '2026-05-01',
    providerIds: { tmdb: '20' }, payload: { id: 's2' }, cachedAt: clock, ttlMs: 3600_000,
  });
  const cachedSeries = await store.listCachedMedia('series');
  assert.deepEqual(cachedSeries.map(c => c.itemId), ['s1', 's2']);
  await store.writePreference('collator_locale', 'sv-SE');
  for (const title of ['Zebra 10', 'Zebra 2', '\u00c4lg']) {
    await store.upsertCachedMedia({ ...cachedSeries[0]!, itemId: title, title });
  }
  assert.deepEqual((await store.listCachedMedia('series')).map(row => row.itemId), ['s1', 'Zebra 2', 'Zebra 10', '\u00c4lg', 's2']);
  await store.writePreference('collator_locale', 'de-DE');
  assert.deepEqual((await store.listCachedMedia('series')).map(row => row.itemId), ['\u00c4lg', 's1', 'Zebra 2', 'Zebra 10', 's2']);

  // Deleting a connection slot cleans up its cached catalog and watch progress.
  await store.deleteConnectionSlot('slot-home');
  assert.equal(await store.activeSlot(), undefined);
  assert.equal(await store.readPreference('preferred_slot'), null);
  assert.equal(await store.readPreference('view_scope'), 'all');
  assert.equal(await adjacentPlugin.get('token'), 'separate-scope');
  assert.equal(await effects.get('token'), null);
  await effects.set('token', 'late');
  assert.deepEqual(await store.scopedPluginStorage('sample-effect', 'slot-home').listKeys(), []);
  await assert.rejects(playbackPluginStorage(store, 'sample-effect', 'slot-home').set('token', 'reopened'), /closed/);
  assert.equal(await sibling.get('token'), 'remote');
  assert.equal(await local.get('token'), 'local');
  assert.equal(await store.getWatchProgress('slot-home', 'm1', 'cut-a'), null);
  assert.deepEqual(await store.listCachedMedia('series'), []);
});
