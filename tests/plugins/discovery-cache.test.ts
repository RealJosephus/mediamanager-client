import assert from 'node:assert/strict';
import test from 'node:test';
import { ClientMediaStore } from '../../packages/sqlite-engine/src/index.ts';
import { connectSource, restoreSource } from '../../packages/plugins/source-tmdb/catalog.mjs';
import { discoveryCache } from '../../packages/plugins/source-tmdb/discovery-cache.mjs';
import { libraryDatabase } from '../sqlite/library-database.ts';

test('discovery revalidates SQLite entries per connection, generation, request and language without storing searches', async t => {
  const store = new ClientMediaStore(await libraryDatabase(t));
  const storage = store.scopedPluginStorage('source-tmdb', 'one');
  const otherStore = store.scopedPluginStorage('source-tmdb', 'two');
  let status = 200, version = 1, reads = 0;
  let stall: ReturnType<typeof Promise.withResolvers<void>> | undefined;
  const context = {
    deviceId: 'desk', appVersion: '1', locale: 'en-US', storage,
    async fetch(input: Parameters<typeof fetch>[0]) {
      const url = new URL(String(input));
      reads++;
      if (stall) await stall.promise;
      if (status !== 200) return new Response(null, { status });
      const row = { id: 8, media_type: 'movie', title: 'Release ' + version, external_ids: { imdb_id: 'tt0000008' } };
      if (url.pathname.endsWith('/movie/8')) return Response.json(row);
      return Response.json({ results: [row], total_pages: 2 });
    },
  };
  await storage.set('settings', '{}');
  await assert.rejects(restoreSource(context), /response/);
  const initial = await connectSource({}, context);
  assert.equal(reads, 0);
  assert.equal((await initial.browseMovies('')).entries[0]?.title, 'Release 1');
  version++;
  assert.equal((await initial.browseMovies('')).entries[0]?.title, 'Release 2');
  assert.equal(reads, 2);
  await initial.signOut();
  const restored = await restoreSource(context);
  status = 503;
  assert.equal((await restored.browseMovies('')).entries[0]?.title, 'Release 2');
  await assert.rejects(restored.browseMovies('', 20), /request/);
  await assert.rejects(restored.browseMovies('', 0, false, 'fr-FR'), /request/);
  await assert.rejects(restored.browseMovies('', 0, false, 'en-US', 'popular'), /request/);
  const other = await connectSource({}, { ...context, storage: otherStore });
  await assert.rejects(other.browseMovies(''), /request/);
  const before = reads;
  version++;
  status = 200;
  stall = Promise.withResolvers<void>();
  const cached = await Promise.all([restored.browseMovies(''), restored.browseMovies('')]);
  assert.equal(reads, before + 1);
  assert.deepEqual(cached.map(page => page.entries[0]?.title), ['Release 2', 'Release 2']);
  stall.resolve();
  stall = undefined;
  await new Promise(resolve => setImmediate(resolve));
  status = 503;
  assert.equal((await restored.browseMovies('')).entries[0]?.title, 'Release 3');
  status = 200;
  const token = 'private-test-credential';
  const changed = await connectSource({ apiToken: token }, context);
  status = 503;
  await assert.rejects(changed.browseMovies(''), /request/);
  status = 200;
  await changed.browseMovies('private query: do not persist');
  await changed.catalogDetails('movie', '8');
  status = 429;
  assert.equal((await changed.details('8')).providerIds.imdb, 'tt0000008');
  status = 401;
  await assert.rejects(changed.details('8'), /unauthorized/);
  status = 503;
  await assert.rejects(changed.details('8'), /request/);
  status = 200;
  await changed.browseTrending('day', 0);
  status = 503;
  assert.equal((await changed.browseTrending('day', 0)).entries[0]?.title, 'Release 3');
  await assert.rejects(changed.browseTrending('week', 0), /request/);
  for (const key of await storage.listKeys()) {
    if (key === 'settings') continue;
    assert.match(key, /^catalog\.v1\.\d+$/);
    assert.doesNotMatch((await storage.get(key))!, /private query|private-test-credential|api_key|Authorization/i);
  }
  await changed.signOut();
});

test('discovery validates the requested page and media type before publishing or reusing a SQLite entry', async t => {
  const store = new ClientMediaStore(await libraryDatabase(t));
  const storage = store.scopedPluginStorage('source-tmdb', 'page-validation');
  const film = { id: 8, media_type: 'movie', title: '  ', original_title: 'Harbour' };
  const show = { id: 8, media_type: 'tv', name: 'Ferries' };
  const first = { page: 1, total_pages: 2, total_results: 21, results: [film] };
  let payload: object | undefined = first;
  const session = await connectSource({}, {
    deviceId: 'desk', appVersion: '1', locale: 'en-US', storage,
    async fetch() { return payload ? Response.json(payload) : new Response(null, { status: 503 }); },
  });
  t.after(() => session.signOut());
  const page = await session.browseMovies('');
  assert.deepEqual(page.entries.map(row => row.title), ['Harbour']);
  assert.equal(page.next, 20);
  const slot = (await storage.listKeys()).find(key => key.startsWith('catalog.'))!;
  const saved = JSON.parse((await storage.get(slot))!);
  payload = undefined;
  for (const change of [{ domain: 'series' }, { title: '  ' }, { providerIds: { tmdb: '9' } }, { playable: true }]) {
    const invalid = structuredClone(saved);
    Object.assign(invalid.data.data.entries[0], change);
    await storage.set(slot, JSON.stringify(invalid));
    await assert.rejects(session.browseMovies(''), /request/);
  }
  const duplicate = structuredClone(saved);
  duplicate.data.data.entries.push({ ...duplicate.data.data.entries[0], title: 'Conflicting translation' });
  await storage.set(slot, JSON.stringify(duplicate));
  await assert.rejects(session.browseMovies(''), /request/);
  await storage.set(slot, JSON.stringify(saved));
  assert.equal((await session.browseMovies('')).entries[0]?.title, 'Harbour');
  payload = first;
  await assert.rejects(session.browseMovies('', 20), /response/);
  await assert.rejects(session.browseMovies('harbour', 20), /response/);
  for (const invalid of [{ results: [film, show] }, { results: [null] }, { results: [{ id: 8, title: {} }] },
    { results: [{ id: 8, title: '  ' }] }, { results: [film, { ...film, id: '8' }] },
    { results: [{ ...film, imdb_id: 'tt8', external_ids: { imdb_id: 'tt9' } }] },
    { total_pages: 0 }, { total_results: 0 }, { total_results: 20 }]) {
    payload = first;
    await session.browseMovies('');
    payload = { ...first, ...invalid };
    await assert.rejects(session.browseMovies(''), /response/);
    payload = undefined;
    await assert.rejects(session.browseMovies(''), /request/);
  }
  payload = { page: 1, total_pages: 1, results: [film, { media_type: 'person' }, show] };
  assert.deepEqual((await session.browseTrending('day', 0)).entries.map(row => [row.domain, row.id]),
    [['movie', '8'], ['series', '8']]);
  payload = { page: 1, total_pages: 1, results: [film, show, film] };
  await assert.rejects(session.browseTrending('day', 0), /response/);
  await assert.rejects(session.browseMovies('harbour'), /response/);
  payload = { page: 2, total_pages: 2, total_results: 20, results: [film] };
  await assert.rejects(session.browseMovies('harbour', 20), /response/);
  payload = { ...film, imdb_id: ' TT8 ', external_ids: { imdb_id: 'tt8' } };
  assert.equal((await session.catalogDetails('movie', '8')).providerIds.imdb, 'tt8');
  payload = { ...film, imdb_id: 'tt8', external_ids: { imdb_id: 'tt9' } };
  await assert.rejects(session.catalogDetails('movie', '8'), /response/);
  payload = { page: 1, total_pages: 0, total_results: 0, results: [] };
  assert.deepEqual(await session.browseSeries(''), { entries: [], next: null, total: 0 });
  payload = undefined;
  assert.deepEqual(await session.browseSeries(''), { entries: [], next: null, total: 0 });
});

test('discovery resumes at the original row inside a cached page, including skipped people', async t => {
  const store = new ClientMediaStore(await libraryDatabase(t));
  const storage = store.scopedPluginStorage('source-tmdb', 'one');
  let online = true;
  const context = {
    deviceId: 'desk', appVersion: '1', locale: 'en-US', storage,
    async fetch(input: Parameters<typeof fetch>[0]) {
      if (!online) return new Response(null, { status: 503 });
      const url = new URL(String(input));
      const page = Number(url.searchParams.get('page'));
      const results = Array.from({ length: 20 }, (_, i) => {
        const id = (page - 1) * 20 + i + 1;
        if (url.pathname.includes('/trending/all/') && i === 1) return { media_type: 'person' };
        if (url.pathname.endsWith('/tv') || url.pathname.includes('/trending/all/') && i === 2)
          return { id, media_type: 'tv', name: 'Show ' + id };
        return { id, media_type: 'movie', title: 'Film ' + id };
      });
      return Response.json({ page, total_pages: 3, total_results: 60, results });
    },
  };
  const session = await connectSource({}, context);
  const ids = (page: { entries: readonly { id: string }[] }) => page.entries.map(row => row.id);
  const movies = await session.browseMovies('', 38);
  assert.deepEqual(ids(movies), ['39', '40']);
  assert.equal(movies.next, 40);
  assert.equal(movies.total, 60);
  assert.deepEqual(ids(await session.browseSeries('Show', 59)), ['60']);
  online = false;
  assert.deepEqual(ids(await session.browseMovies('', 37)), ['38', '39', '40']);
  const firstKey = (await storage.listKeys()).find(key => key.startsWith('catalog.'))!;
  const savedMovies = JSON.parse((await storage.get(firstKey))!);
  savedMovies.data.data.total = 39;
  await storage.set(firstKey, JSON.stringify(savedMovies));
  await assert.rejects(session.browseMovies('', 38), /request/);
  online = true;
  const trending = await session.browseTrending('day', 22);
  assert.equal(trending.entries[0]?.id, '23');
  assert.equal(trending.entries[0]?.domain, 'series');
  assert.equal(trending.entries.length, 18);
  assert.equal(trending.next, 40);
  assert.ok(trending.entries.every(row => !('sourceIndex' in row)));
  await session.signOut();
  online = false;
  const restored = await restoreSource(context);
  t.after(() => restored.signOut());
  assert.deepEqual(ids(await restored.browseTrending('day', 21)), ids(trending));
  assert.deepEqual(ids(await restored.browseTrending('day', 23)), ids(trending).slice(1));
  for (const key of await storage.listKeys()) {
    if (!key.startsWith('catalog.')) continue;
    const saved = JSON.parse((await storage.get(key))!);
    const data = saved.data.data;
    if (data.total !== undefined) continue;
    data.entries[1].sourceIndex = data.entries[0].sourceIndex;
    await storage.set(key, JSON.stringify(saved));
  }
  await assert.rejects(restored.browseTrending('day', 22), /request/);
});

test('revoking discovery stops searches and shared refreshes across languages without retrying the connection', async t => {
  const store = new ClientMediaStore(await libraryDatabase(t));
  for (const reason of ['signOut', 'disable']) {
    const storage = store.scopedPluginStorage('source-tmdb', reason);
    const owner = new AbortController();
    const signals: AbortSignal[] = [];
    const ready = Promise.withResolvers<void>();
    const late = Promise.withResolvers<Response>();
    const session = await connectSource({}, {
      deviceId: 'desk', appVersion: '1', locale: 'en-US', storage, signal: owner.signal,
      async fetch(input, init) {
        const signal = init?.signal;
        assert.ok(signal);
        signals.push(signal);
        if (signals.length === 2) ready.resolve();
        if (String(input).includes('/search/')) return late.promise;
        return new Promise<Response>((_, reject) => {
          signal.addEventListener('abort', () => reject(new Error('interrupted')), { once: true });
        });
      },
    });
    const operations = [session.browseMovies(''), session.browseMovies(''), session.browseSeries('harbour', 0, 'fr-FR')];
    const settled = Promise.all(operations.map(operation => assert.rejects(operation, /closed/)));
    await ready.promise;
    if (reason === 'disable') owner.abort();
    else await session.signOut();
    let discarded = false;
    late.resolve(new Response(new ReadableStream({ cancel() { discarded = true; } })));
    assert.equal(signals.length, 2);
    assert.ok(signals.every(signal => signal.aborted));
    await settled;
    assert.equal(discarded, true);
    await assert.rejects(session.browseMovies('another query'), /closed/);
    assert.equal(signals.length, 2);
    assert.deepEqual(await storage.listKeys(), ['settings']);
  }
});

test('filmographies share one person request while seasons and subject pages have independent owners', async t => {
  const storage = new ClientMediaStore(await libraryDatabase(t)).scopedPluginStorage('source-tmdb', 'credits');
  const requests: { path: string; signal: AbortSignal; reply: ReturnType<typeof Promise.withResolvers<Response>> }[] = [];
  const session = await connectSource({}, {
    deviceId: 'desk', appVersion: '1', locale: 'en-US', storage,
    async fetch(input, init) {
      const signal = init?.signal;
      assert.ok(signal);
      const reply = Promise.withResolvers<Response>();
      requests.push({ path: new URL(String(input)).pathname, signal, reply });
      return reply.promise;
    },
  });
  t.after(() => session.signOut());
  const left = new AbortController(), right = new AbortController();
  const closed = [
    session.videoExtras('9', 'filmography', 0, 'movie', left.signal),
    session.seasonEpisodes('7', '0', 'en-US', left.signal),
    session.videoExtras('7', 'genre', 0, { name: 'Drama', id: '18', domain: 'series' }, left.signal),
  ].map(task => assert.rejects(task, /back/));
  const remaining = session.videoExtras('9', 'filmography', 0, 'series', right.signal);
  assert.deepEqual(requests.map(request => request.path), ['/3/person/9', '/3/tv/7/season/0', '/3/discover/tv']);
  left.abort(Error('back'));
  await Promise.all(closed);
  assert.deepEqual(requests.map(request => request.signal.aborted), [false, true, true]);
  requests[0]!.reply.resolve(Response.json({ id: 9, combined_credits: { cast: [
    { media_type: 'tv', id: 7, name: 'Marsh' }, { media_type: 'movie', id: 7, title: 'Shore' },
  ] } }));
  requests[1]!.reply.resolve(Response.json({ season_number: 0, episodes: [{ id: 11, episode_number: 1, name: 'Obsolete' }] }));
  requests[2]!.reply.resolve(Response.json({ results: [{ id: 8, name: 'Obsolete' }], total_pages: 1 }));
  assert.deepEqual((await remaining).entries.map(row => row.title), ['Marsh']);
  await new Promise(resolve => setImmediate(resolve));
  const keys = (await storage.listKeys()).filter(key => key.startsWith('catalog.'));
  assert.equal(keys.length, 1);
  const saved = (await storage.get(keys[0]!))!;
  assert.match(saved, /Marsh/);
  assert.doesNotMatch(saved, /Obsolete|Shore/);
});

test('shared discovery reads cancel per viewer and never let a late response evict its replacement', async t => {
  const storage = new ClientMediaStore(await libraryDatabase(t)).scopedPluginStorage('source-tmdb', 'shared');
  const requests: { signal: AbortSignal; reply: ReturnType<typeof Promise.withResolvers<Response>> }[] = [];
  const session = await connectSource({}, {
    deviceId: 'desk', appVersion: '1', locale: 'en-US', storage,
    async fetch(_input, init) {
      const signal = init?.signal;
      assert.ok(signal);
      const reply = Promise.withResolvers<Response>();
      requests.push({ signal, reply });
      return reply.promise;
    },
  });
  t.after(() => session.signOut());
  const answer = (title: string) => Response.json({ results: [{ id: 8, media_type: 'movie', title }], total_pages: 1 });
  for (const term of ['shared query', '']) {
    const read = (owner: AbortController) => session.browseMovies(term, 0, false, 'en-US', 'popular', owner.signal);
    const left = new AbortController(), right = new AbortController();
    const first = assert.rejects(read(left), /left/), second = read(right);
    const start = requests.at(-1)!;
    left.abort(Error('left'));
    await first;
    assert.equal(start.signal.aborted, false);
    start.reply.resolve(answer('Current'));
    assert.equal((await second).entries[0]?.title, 'Current');
    const old = new AbortController();
    const cancelled = assert.rejects(read(old), /replaced/);
    const before = requests.at(-1)!;
    old.abort(Error('replaced'));
    await cancelled;
    assert.equal(before.signal.aborted, true);
    const replacement = read(new AbortController());
    const after = requests.at(-1)!;
    assert.notEqual(after, before);
    before.reply.resolve(answer('Obsolete'));
    await new Promise(resolve => setImmediate(resolve));
    const joined = read(new AbortController());
    assert.equal(requests.at(-1), after);
    after.reply.resolve(answer('Replacement'));
    assert.deepEqual((await Promise.all([replacement, joined])).map(page => page.entries[0]?.title), ['Replacement', 'Replacement']);
  }
  assert.equal(requests.length, 6);
  const refresh = new AbortController();
  const snapshot = await session.browseMovies('', 0, false, 'en-US', 'popular', refresh.signal);
  assert.equal(snapshot.entries[0]?.title, 'Replacement');
  refresh.abort();
  const last = requests.at(-1)!;
  assert.ok(last.signal.aborted);
  last.reply.resolve(answer('Abandoned refresh'));
  await new Promise(resolve => setImmediate(resolve));
  const slots = (await storage.listKeys()).filter(key => key.startsWith('catalog.'));
  assert.equal(slots.length, 1);
  assert.match((await storage.get(slots[0]!))!, /Replacement/);
});

test('a late native cache write cannot replace a newer snapshot or erase the last confirmed edition on cancellation', async t => {
  const storage = new ClientMediaStore(await libraryDatabase(t)).scopedPluginStorage('source-tmdb', 'bridge');
  for (const replace of [false, true]) {
    const entered = Promise.withResolvers<void>(), finish = Promise.withResolvers<void>();
    const cache = discoveryCache({
      get: key => storage.get(key),
      async set(key, raw) {
        if (raw.includes('Abandoned')) { entered.resolve(); await finish.promise; }
        await storage.set(key, raw);
      },
    }, String(replace), 'secret');
    const load = (read: () => Promise<string>, owner?: AbortSignal) =>
      cache.load(['en-US', 'details', 1], read, value => typeof value === 'string', owner);
    await load(async () => 'Confirmed');
    const owner = new AbortController();
    const stale = assert.rejects(load(async () => 'Abandoned', owner.signal), /superseded/);
    await entered.promise;
    owner.abort(Error('superseded'));
    await stale;
    // Neither another bucket nor the replacement's network fetch waits
    // for a write that is still in the native message queue.
    const opened = Promise.withResolvers<void>();
    const next = load(async () => {
      opened.resolve();
      if (!replace) throw Error('request');
      return 'Replacement';
    });
    await opened.promise;
    assert.equal(await cache.load(['en-US', 'details', 2], async () => 'Other', value => !!value), 'Other');
    finish.resolve();
    const expected = replace ? 'Replacement' : 'Confirmed';
    assert.equal(await next, expected);
    assert.equal(await load(async () => { throw Error('request'); }), expected);
    for (const key of await storage.listKeys()) assert.doesNotMatch((await storage.get(key))!, /Abandoned/);
    cache.close();
  }
});

test('expired, corrupt, invalidated and oversized discovery entries never mask errors or escape their bounded storage', async t => {
  const store = new ClientMediaStore(await libraryDatabase(t));
  const storage = store.scopedPluginStorage('source-tmdb', 'cache');
  const controller = new AbortController();
  const cache = discoveryCache(storage, 'generation', 'secret', controller.signal);
  const load = (read: () => Promise<string>, id = 1) =>
    cache.load(['en-US', 'details', id], read, value => typeof value === 'string');
  const offline = async () => { throw Error('request'); };
  const prime = () => load(async () => 'Value');
  await prime();
  const [slot] = await storage.listKeys();
  const row = JSON.parse((await storage.get(slot!))!);
  for (const raw of ['{', JSON.stringify({ ...row, time: 1 }), JSON.stringify({ ...row, data: {} }),
    JSON.stringify({ ...row, key: 'different query' })]) {
    await storage.set(slot!, raw);
    await assert.rejects(load(offline), /request/);
  }
  await prime();
  await assert.rejects(load(async () => { throw Error('response'); }), /response/);
  await assert.rejects(load(offline), /request/);
  await prime();
  await assert.rejects(load(async () => { throw Object.assign(Error('request'), { status: 404 }); }), /request/);
  await assert.rejects(load(offline), /request/);
  await prime();
  assert.equal((await load(async () => 'x'.repeat(100_000))).length, 100_000);
  await assert.rejects(load(offline), /request/);
  for (let id = 1; id <= 256; id++) await load(async () => 'entry ' + id, id);
  assert.ok((await storage.listKeys()).length <= 128);
  await prime();
  const delayed = Promise.withResolvers<string>();
  const pending = load(() => delayed.promise);
  controller.abort();
  delayed.resolve('must not be saved');
  await assert.rejects(pending, /closed/);
  assert.equal(JSON.parse((await storage.get(slot!))!).data, 'Value');
});
