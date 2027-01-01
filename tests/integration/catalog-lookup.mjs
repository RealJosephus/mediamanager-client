import assert from 'node:assert/strict';
import { AsyncLocalStorage } from 'node:async_hooks';
import { channel } from 'node:diagnostics_channel';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { createLibraryHub } from '../../packages/app-state/src/library.ts';
import { ClientMediaStore } from '../../packages/sqlite-engine/src/index.ts';
import * as manager from '../../packages/plugins/source-mediamanager/catalog.mjs';
import * as jellyfin from '../../packages/plugins/source-jellyfin/catalog.mjs';
import * as emby from '../../packages/plugins/source-emby/catalog.mjs';
import managerManifest from '../../packages/plugins/source-mediamanager/manifest.json' with { type: 'json' };
import jellyfinManifest from '../../packages/plugins/source-jellyfin/manifest.json' with { type: 'json' };
import embyManifest from '../../packages/plugins/source-emby/manifest.json' with { type: 'json' };

async function verifyGuideDisconnects(t, hub, slots, postgres, schema, pageContext) {
  const lock = new postgres.Client({ connectionString: process.env.MEDIAMANAGER_TEST_POSTGRES });
  const observer = new postgres.Client({ connectionString: process.env.MEDIAMANAGER_TEST_POSTGRES });
  const table = postgres.escapeIdentifier(schema) + '."BaseItems"';
  await lock.connect();
  // Scheduled library work can issue the identical navigation statement.
  // Correlate each real HTTP request with its PostgreSQL backend and still
  // require the actual statement to be waiting in the database lock queue.
  const incoming = channel('http.server.request.start'), context = new AsyncLocalStorage();
  const identify = ({ request }) => context.enterWith(request.headers['x-test-guide-page']);
  const owners = new Map(), query = postgres.Client.prototype.query;
  const observed = t.mock.method(postgres.Client.prototype, 'query', function (...args) {
    const text = typeof args[0] === 'string' ? args[0] : args[0]?.text;
    if (text?.includes('/* navigation-root-ids */')) {
      const owner = context.getStore();
      if (owner) owners.set(this.processID, owner);
      else owners.delete(this.processID);
    }
    return query.apply(this, args);
  });
  incoming.subscribe(identify);
  const waiting = async (label, count) => {
    const deadline = Date.now() + 10000;
    for (;;) {
      const { rows } = await observer.query(`SELECT DISTINCT l.pid, l.mode,
          a.query LIKE '%/* navigation-root-ids */%' AS navigation
        FROM pg_locks l JOIN pg_stat_activity a ON l.pid = a.pid
        WHERE NOT l.granted AND l.relation = $1::regclass AND $2 = ANY(pg_blocking_pids(l.pid))`,
      [table, lock.processID]);
      const readers = rows.filter(row => row.navigation && owners.has(row.pid)).map(row => row.pid);
      const current = readers.filter(pid => owners.get(pid) === label);
      if (readers.length === count && current.length === count - 1 && readers.some(pid => owners.get(pid) === 'retained')) return readers;
      assert.ok(Date.now() < deadline, label + ': expected ' + count + ' blocked navigation readers, locks ' +
        JSON.stringify(rows.map(row => ({ ...row, owner: owners.get(row.pid) }))));
      await delay(25, undefined, { signal: t.signal });
    }
  };
  // Keep the original request blocked, including while another page for the
  // very same account is retired. A replacement backend cannot stand in for it.
  const kept = new AbortController();
  let retained;
  try {
    await observer.connect();
    await lock.query('BEGIN');
    await lock.query('LOCK TABLE ' + table + ' IN ACCESS EXCLUSIVE MODE');
    retained = pageContext.run('retained', () => hub.liveChannels(slots[0].slotId, 0, false, undefined, kept.signal));
    let releasing = false;
    const premature = retained.then(() => {
      if (!releasing) assert.fail('The retained page returned through the table lock.');
    });
    const original = await Promise.race([waiting('retained guide', 1), premature]);
    for (const { slotId, pluginId } of slots) {
      for (const [page, readers, load] of [
        ['favorites', 1, signal => hub.liveChannels(slotId, 0, true, undefined, signal)],
        ['on air', 1, signal => hub.suggestedPrograms(slotId, { when: 'now' }, 0, signal)],
        ['recordings', 2, signal => hub.recordings(slotId, 0, signal)],
      ]) {
        const owner = new AbortController();
        const label = pluginId + ' ' + page;
        const pending = pageContext.run(label, () => load(owner.signal));
        const cancelled = assert.rejects(pending, reason => owner.signal.aborted && reason === owner.signal.reason);
        try {
          const blocked = await Promise.race([waiting(label, readers + 1), premature, cancelled]);
          assert.ok(blocked.includes(original[0]), label + ' displaced the retained reader');
        } finally { owner.abort(new Error('Left ' + label)); }
        await cancelled;
        assert.deepEqual(await Promise.race([waiting(label, 1), premature]), original, label);
      }
    }
    releasing = true;
    await lock.query('ROLLBACK');
    assert.ok(Array.isArray((await retained).entries));
    for (const { slotId } of slots) assert.ok(Array.isArray((await hub.liveChannels(slotId)).entries));
  } finally {
    incoming.unsubscribe(identify);
    context.disable();
    observed.mock.restore();
    kept.abort();
    await Promise.all([lock.end(), observer.end()]);
    await retained?.catch(() => {});
  }
}

export async function verifyCatalogLookup(t, { provision, address, movie, title, imdb, resumeMovie, file, postgres, schema }) {
  const plugins = [[managerManifest, manager], [jellyfinManifest, jellyfin], [embyManifest, emby]]
    .map(([manifest, module]) => ({ manifest, connect: module.connectSource, restore: module.restoreSource }));
  const db = new DatabaseSync(':memory:');
  db.exec(await readFile(new URL('../../packages/sqlite-engine/schema/schema.sql', import.meta.url), 'utf8'));
  const requests = [];
  const pageContext = new AsyncLocalStorage();
  const mediaStore = new ClientMediaStore({
    run(sql, params = []) { db.prepare(sql).run(...params); },
    query: (sql, params = []) => db.prepare(sql).all(...params),
  });
  const open = () => createLibraryHub(plugins, '1', {
    mediaStore,
    fetchSource: (_, plugin) => async (input, init) => {
      const { pathname, searchParams } = new URL(input);
      if (pathname.endsWith('/Items/ByProviderIds') || searchParams.has('SearchTerm')) {
        requests.push([plugin, searchParams.get('imdb'), searchParams.get('SearchTerm'), searchParams.get('StartIndex')]);
      }
      const page = pageContext.getStore();
      if (!page) return fetch(input, init);
      const headers = new Headers(init?.headers ?? input.headers);
      headers.set('x-test-guide-page', page);
      return fetch(input, { ...init, headers });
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
    await t.test('retiring guide and recording pages cancels only their own SQL readers on all three sources',
      child => verifyGuideDisconnects(child, hub, slots, postgres, schema, pageContext));
    const prefix = (await readFile(file)).subarray(0, 64);
    for (const [index, source] of [manager, jellyfin, emby].entries()) {
      const { slotId, pluginId } = slots[index];
      await t.test(pluginId + ' keeps both resume positions without indexing an episode as a movie', async () => {
        const resume = async () => (await hub.browse('', 0, true, slotId)).entries;
        assert.deepEqual(await resume(), []);
        const series = (await hub.browseSeries('', 0, slotId)).entries.find(row => row.title === 'Winter crossings');
        assert.ok(series);
        const season = (await hub.seriesSeasons(series.id, slotId)).seasons.find(row => row.number === 1);
        assert.ok(season);
        const episode = (await hub.seasonEpisodes(series.id, season.id, slotId)).find(row => row.episodeNumber === 1);
        assert.ok(episode);
        // The scanned MP4 and the episode are two distinct library records
        // backed by byte-identical copies. History belongs to the item.
        for (const [id, position] of [[resumeMovie, 13.5], [episode.id, 21.75]]) {
          const stream = await hub.prepare(id, 0, source.playbackTypes, true, { slotId });
          const bytes = await fetch(stream.url, { headers: { Range: 'bytes=0-63' } });
          assert.equal(bytes.status, 206);
          assert.deepEqual(Buffer.from(await bytes.arrayBuffer()), prefix);
          await hub.update(stream.id, 'start', 0, false);
          await hub.update(stream.id, 'progress', position, true);
          await hub.update(stream.id, 'stop', position, true);
        }
        const entries = await resume();
        assert.deepEqual(entries.map(row => [row.kind, row.id, row.position]).sort(), [
          ['episode', episode.id, 21.75], ['movie', resumeMovie, 13.5],
        ]);
        const indexed = (await mediaStore.listCachedMedia('movie')).filter(row => row.slotId === slotId);
        assert.deepEqual(indexed.map(row => row.itemId).sort(), [movie, resumeMovie].sort());
      });
    }
    async function policy(index, changes) {
      const viewer = accounts[index];
      await provision('/Users/' + viewer.Id + '/Policy', { ...viewer.Policy, ...changes });
      assert.equal(await hub.refreshAccess(slots[index].slotId), true);
    }
    async function search() {
      const start = requests.length;
      const page = await hub.browseMerged('movie', title);
      assert.deepEqual(page.warnings, []);
      assert.deepEqual(requests.splice(start).sort(), slots.map(slot => [slot.pluginId, null, title, '0']).sort());
      const card = page.entries.find(row => row.targetItemId === movie);
      assert.ok(card);
      return card;
    }
    await t.test('a read-only poster stays visible while playback moves to the next authorized server', async () => {
      const before = await search();
      assert.equal(before.targetSlotId, second.slotId);
      await policy(1, { EnableMediaPlayback: false });
      assert.deepEqual(await order(), [first.slotId, third.slotId]);
      await assert.rejects(hub.prepare(movie, 0, jellyfin.playbackTypes, true, { slotId: second.slotId }), /forbidden/);
      const restricted = await search();
      assert.equal(restricted.cardSlotId, second.slotId);
      for (const card of [before, restricted]) {
        const selected = await hub.resolveMergedEntry(card);
        assert.equal(selected.targetSlotId, first.slotId);
        assert.deepEqual(selected.playableSources.map(row => row.slotId), [first.slotId, third.slotId]);
        assert.deepEqual(selected.allSources.filter(row => row.restricted).map(row => row.slotId), [second.slotId]);
      }
      await policy(1, { EnableMediaPlayback: true });
      assert.deepEqual(await order(), [second.slotId, first.slotId, third.slotId]);
      assert.equal((await hub.resolveMergedEntry(restricted)).targetSlotId, second.slotId);
    });
    await t.test('revoking every library invalidates old cards and cached identities on each protocol', async () => {
      for (const index of [0, 1, 2]) {
        const { slotId } = slots[index];
        const before = await search();
        const previous = before.playableSources.find(source => source.slotId === slotId);
        assert.ok(previous);
        await policy(index, { EnableAllFolders: false, EnabledFolders: [] });
        await assert.rejects(hub.resolveMergedEntry(before), /unavailable/);
        await assert.rejects(hub.details(movie, undefined, slotId, false, { ...previous, ...query }), /configuration-changed/);
        const remaining = [second.slotId, first.slotId, third.slotId].filter(id => id !== slotId);
        const visible = await search();
        assert.deepEqual(visible.playableSources.map(row => row.slotId), remaining);
        assert.ok(!visible.allSources.some(row => row.slotId === slotId));
        const start = requests.length;
        assert.deepEqual(await order(), remaining);
        assert.deepEqual(requests.splice(start), [[slots[index].pluginId,
          index === 0 ? imdb : null, index === 0 ? null : title, '0']]);
        await policy(index, { EnableAllFolders: true });
        assert.deepEqual((await search()).playableSources.map(row => row.slotId), [second.slotId, first.slotId, third.slotId]);
      }
    });
    await hub.removeSlot(second.slotId);
    assert.deepEqual(await order(), [first.slotId, third.slotId]);
    assert.ok(requests.every(([plugin]) => plugin === jellyfinManifest.id));
  } finally {
    try { await hub.signOut(); } finally { await hub.close(); db.close(); }
  }
}
