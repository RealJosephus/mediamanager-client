import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { createMemoryBackend, createScopedStorage, type SourcePluginConnectContext } from '../../packages/plugin-sdk/src/index.ts';
import * as emby from '../../packages/plugins/source-emby/catalog.mjs';
import * as jellyfin from '../../packages/plugins/source-jellyfin/catalog.mjs';
import * as mediamanager from '../../packages/plugins/source-mediamanager/catalog.mjs';

const plugins = { jellyfin, emby, mediamanager };
const users = { Alice: 'a'.repeat(32), Bob: 'b'.repeat(32) };
const address = 'https://library.example/reverse';

function fixture(kind: keyof typeof plugins, version = '10.11.0') {
  const plugin = plugins[kind];
  const embyServer = kind === 'emby';
  const base = new URL(address + (embyServer ? '/emby/' : '/'));
  const id = embyServer ? '41' : 'c'.repeat(32);
  const backend = createMemoryBackend();
  const pending = Promise.withResolvers<AbortSignal>();
  const requests: { method: string; path: string; query: URLSearchParams; body?: Record<string, unknown> }[] = [];
  const item: Record<string, unknown> = {
    Id: id, Type: 'Book', Name: 'Waterlines', Overview: 'Two shores.', Path: '/library/Waterlines.PDF',
    RunTimeTicks: null, ImageTags: { Primary: 'cover' }, ServerId: 'original',
  };
  const userData = { PlaybackPositionTicks: 0, IsFavorite: true, Played: false, PlayCount: 7, Rating: 8 };
  const states = { Alice: { ...userData }, Bob: { ...userData } };
  function connect(account: keyof typeof users, slot = account.toLowerCase(), server = 'original') {
    const user = users[account];
    const context: SourcePluginConnectContext = {
      storage: createScopedStorage(backend, 'source-' + kind, slot), deviceId: 'reader', appVersion: '1', locale: 'en-US',
      async fetch(input, init) {
        const url = new URL(String(input));
        assert.ok(url.href.startsWith(base.href));
        const path = url.pathname.slice(base.pathname.length), method = init?.method ?? 'GET';
        const body = init?.body ? JSON.parse(String(init.body)) : undefined;
        requests.push({ method, path, body, query: url.searchParams });
        if (path === 'System/Info/Public') return Response.json({ Version: version });
        const Policy = { SyncPlayAccess: 'None', IsAdministrator: false };
        if (path === 'Users/Me') return Response.json({ Id: user, ServerId: server, Name: account, Policy });
        if (path === 'Users/AuthenticateByName') return Response.json({
          AccessToken: account, ...(kind === 'mediamanager' && { ServerId: server }),
          User: { Id: user, Name: account, ...(kind !== 'mediamanager' && { ServerId: server }), Policy },
        });
        const headers = new Headers(init?.headers);
        assert.ok(headers.get(embyServer ? 'X-Emby-Authorization' : 'Authorization')?.includes('Token="' + account + '"'));
        const items = 'Users/' + user + '/Items';
        if (path === items && url.searchParams.get('SearchTerm') === 'pending') {
          const signal = init?.signal;
          assert.ok(signal);
          pending.resolve(signal);
          return new Response(new ReadableStream({
            start(controller) {
              controller.enqueue(new TextEncoder().encode('{"Items":['));
              signal.addEventListener('abort', () => controller.error(signal.reason), { once: true });
            },
          }));
        }
        if (path === items) return Response.json({ Items: [{ ...item, UserData: states[account] },
          { Id: 'unrelated', Type: 'AudioBook', Name: 'Spoken edition' }], TotalRecordCount: 63 });
        if (path === items + '/' + id) return Response.json({ ...item, UserData: states[account] });
        if (path === 'UserItems/' + id + '/UserData' && method === 'POST' && !embyServer) {
          Object.assign(states[account], body);
          return Response.json(states[account]);
        }
        if (path === 'Sessions/Logout') return new Response(null, { status: 204 });
        throw new Error('Unexpected request ' + method + ' ' + path);
      },
    };
    return { context, session: plugin.connectSource({ address, username: account, password: '' }, context) };
  }
  return { plugin, id, item, states, requests, connect, base, pending };
}

for (const kind of ['jellyfin', 'emby', 'mediamanager'] as const) {
  test(kind + ' stops a partial shelf response without closing the book session', { timeout: 10000 }, async () => {
    const { connect, requests, pending, id } = fixture(kind);
    const reader = await connect('Alice').session;
    assert.equal(reader.accountKind, 'user');
    await assert.rejects(reader.browseBooks('private search', 0, AbortSignal.abort()), /forbidden/);
    assert.deepEqual(requests.map(call => call.path), ['Users/AuthenticateByName']);
    const owner = new AbortController();
    const page = reader.browseBooks('pending', 0, owner.signal);
    const signal = await pending.promise;
    owner.abort(new Error('left shelf'));
    assert.equal(signal.aborted, true);
    await assert.rejects(page, /left shelf|request|forbidden/);
    assert.equal((await reader.bookManifest(id)).id, id);
  });

  test(kind + ' browses only the requested page and opens a verified book on the authenticated server', async () => {
    const { id, item, requests, connect, base } = fixture(kind);
    const manifest = JSON.parse(await readFile(new URL('../../packages/plugins/source-' + kind + '/manifest.json', import.meta.url), 'utf8'));
    assert.ok(manifest.sourceCapabilities.includes('reader'));
    const reader = await connect('Alice').session;
    assert.equal(reader.accountKind, 'user');
    assert.equal(reader.serverId, 'original');
    await assert.rejects(reader.reportBookProgress(id, { page: 1 }), /response/);
    await assert.rejects(reader.browseBooks('private search', -1), /response/);
    assert.deepEqual(requests.map(call => call.path), ['Users/AuthenticateByName']);
    item.RunTimeTicks = 10_000_000;
    const page = await reader.browseBooks('  Water  ', 40);
    assert.deepEqual([page.entries.length, page.entries[0]?.title, page.entries[0]?.overview, page.next], [1, 'Waterlines', 'Two shores.', 42]);
    assert.deepEqual([page.entries[0]?.duration, page.entries[0]?.position], [0, 0]);
    const query = requests.at(-1)!.query;
    assert.deepEqual(['SearchTerm', 'StartIndex', 'Limit', 'IncludeItemTypes', 'EnableUserData'].map(key => query.get(key)),
      ['Water', '40', '40', 'Book', 'true']);
    const key = kind === 'emby' ? 'api_key' : 'ApiKey';
    const cover = new URL(page.entries[0]!.posterUrl!);
    assert.equal(cover.searchParams.get(key), 'Alice');
    assert.equal(cover.pathname, base.pathname + 'Items/' + id + '/Images/Primary');
    item.Path = 'https://storage.example/file.PDF?temporary=private';
    const book = await reader.bookManifest(id);
    assert.equal(book.format, 'pdf');
    assert.equal(book.posterUrl, cover.href);
    const file = new URL(book.url);
    assert.equal(file.origin, base.origin);
    assert.equal(file.pathname, base.pathname + 'Items/' + id + '/File');
    assert.deepEqual([...file.searchParams], [[key, 'Alice']]);
    item.Path = '/library/Waterlines #02.CBR';
    assert.equal((await reader.bookManifest(id)).format, 'cbr');
    delete item.Path;
    item.MediaSources = [{ Container: 'EPUB' }];
    assert.equal((await reader.bookManifest(id)).format, 'epub');
    item.Container = 'CBZ';
    assert.equal((await reader.bookManifest(id)).format, 'cbz');
    item.MediaSources = [];
    item.Container = kind === 'emby' ? 'cb7' : 'mobi';
    await assert.rejects(reader.bookManifest(id), /unsupported/);
    await assert.rejects(reader.reportBookProgress(id, { page: 2 }), /response/);
    item.Container = 'pdf';
    for (const [field, value] of [['ServerId', 'foreign'], ['Id', kind === 'emby' ? '42' : 'd'.repeat(32)], ['Type', 'Movie']] as const) {
      const old = item[field]; item[field] = value;
      await assert.rejects(reader.bookManifest(id), /response/);
      item[field] = old;
    }
    const before = requests.length;
    await assert.rejects(reader.bookManifest('../other'), /response/);
    assert.equal(requests.length, before);
  });

  test(kind + ' keeps encrypted and unknown-length book state across restore within the originating account', async () => {
    const { plugin, id, item, states, requests, connect } = fixture(kind);
    const { context, session } = connect('Alice');
    const reader = await session;
    assert.equal(reader.accountKind, 'user');
    const baseline = { ...states.Alice };
    for (const runtime of [undefined, null, 0, 'bad', -1]) {
      item.RunTimeTicks = runtime;
      const book = await reader.bookManifest(id);
      assert.deepEqual([book.durationKnown, book.position, book.finished], [false, 0, false]);
    }
    await assert.rejects(reader.reportBookProgress(id, { page: 0.5 }), /response/);
    await assert.rejects(reader.reportBookProgress(id, { page: 1, fraction: 0.1 }), /response/);
    await assert.rejects(reader.reportBookProgress(id, { page: Number.MAX_SAFE_INTEGER }), /response/);
    const secondWindow = await plugin.restoreSource(context);
    assert.equal(secondWindow.accountKind, 'user');
    await secondWindow.bookManifest(id);
    await reader.reportBookProgress(id, { page: 2, finished: true });
    await secondWindow.reportBookProgress(id, { page: 1 });
    const restored = await plugin.restoreSource(context);
    assert.equal(restored.accountKind, 'user');
    assert.equal(restored.serverId, 'original');
    const mine = await restored.bookManifest(id);
    assert.deepEqual([mine.position, mine.finished], [1, true]);
    assert.deepEqual(states.Alice, baseline);
    assert.deepEqual(requests.filter(call => call.method === 'POST').map(call => call.path), ['Users/AuthenticateByName']);
    const bob = await connect('Bob', 'alice').session;
    assert.equal(bob.accountKind, 'user');
    const theirs = await bob.bookManifest(id);
    assert.deepEqual([theirs.position, theirs.finished], [0, false]);
    item.ServerId = 'replacement';
    const replacement = await connect('Alice', 'alice', 'replacement').session;
    assert.equal(replacement.accountKind, 'user');
    const other = await replacement.bookManifest(id);
    assert.deepEqual([other.position, other.finished], [0, false]);
  });
}

test('MediaManager enforces the measured page count and uses only the native reading direction field', async () => {
  const { item, id, states, requests, connect } = fixture('mediamanager');
  const reader = await connect('Alice').session;
  assert.equal(reader.accountKind, 'user');
  item.RunTimeTicks = 30000;
  item.readingDirection = 'rtl';
  assert.equal((await reader.bookManifest(id)).readingDirection, undefined);
  item.ReadingDirection = 'RTL';
  assert.equal((await reader.bookManifest(id)).readingDirection, 'rtl');
  await assert.rejects(reader.reportBookProgress(id, { page: 3 }), /response/);
  assert.equal(states.Alice.PlaybackPositionTicks, 0);
  await reader.reportBookProgress(id, { page: 2, finished: true });
  assert.equal(states.Alice.PlaybackPositionTicks, 20000);
  assert.ok(states.Alice.Played);
  assert.ok(Number.isFinite(Date.parse(String(requests.at(-1)?.body?.LastPlayedDate))));
  item.Container = 'epub';
  item.RunTimeTicks = 10_000_000;
  await reader.bookManifest(id);
  await reader.reportBookProgress(id, { fraction: 0.125 });
  assert.deepEqual([states.Alice.PlaybackPositionTicks, states.Alice.Played], [1_250_000, true]);
});

test('Jellyfin 13 starts at server progress and keeps restricted reader updates private across restore', async () => {
  const { plugin, item, id, states, requests, connect } = fixture('jellyfin', '13.0.0');
  item.RunTimeTicks = 200000;
  states.Alice.PlaybackPositionTicks = 20000;
  const { context, session } = connect('Alice');
  const reader = await session;
  assert.equal(reader.accountKind, 'user');
  const initial = await reader.bookManifest(id);
  assert.deepEqual([initial.durationKnown, initial.position, initial.finished], [true, 2, false]);
  await reader.reportBookProgress(id, { page: 4, finished: true });
  const restored = await plugin.restoreSource(context);
  assert.equal(restored.accountKind, 'user');
  const mine = await restored.bookManifest(id);
  assert.deepEqual([mine.durationKnown, mine.position, mine.finished], [true, 4, true]);
  assert.deepEqual(states.Alice, { ...states.Bob, PlaybackPositionTicks: 20000 });
  const bob = await connect('Bob', 'alice').session;
  assert.equal(bob.accountKind, 'user');
  const other = await bob.bookManifest(id);
  assert.deepEqual([other.position, other.finished], [0, false]);
  assert.deepEqual(requests.filter(call => call.method === 'POST').map(call => call.path),
    ['Users/AuthenticateByName', 'Users/AuthenticateByName']);
});

test('Jellyfin saves page and EPUB units with a positive runtime and preserves other user fields', async () => {
  const { item, id, states, requests, connect } = fixture('jellyfin');
  const reader = await connect('Alice').session;
  assert.equal(reader.accountKind, 'user');
  item.RunTimeTicks = 10_000_000; // The default for every book in 10.9, 10.10 and 10.11.
  states.Alice.Played = true;
  await reader.bookManifest(id);
  await reader.reportBookProgress(id, { page: 1200, finished: false });
  assert.deepEqual(requests.at(-1)!.body, { PlaybackPositionTicks: 12_000_000 });
  assert.equal((await reader.bookManifest(id)).position, 1200);
  item.Container = 'epub';
  await reader.bookManifest(id);
  await assert.rejects(reader.reportBookProgress(id, { fraction: 1.01 }), /response/);
  await reader.reportBookProgress(id, { fraction: 0.375, finished: true });
  assert.deepEqual(requests.at(-1)!.body, { PlaybackPositionTicks: 3_750_000, Played: true });
  assert.equal((await reader.bookManifest(id)).position, 0.375);
  assert.deepEqual(states.Alice, { ...states.Bob, Played: true, PlaybackPositionTicks: 3_750_000 });
  item.Container = 'cb7';
  item.RunTimeTicks = 30_000; // Two images and a metadata entry in a probed archive.
  states.Alice.Played = false;
  await reader.bookManifest(id);
  await reader.reportBookProgress(id, { page: 1 });
  assert.deepEqual(requests.at(-1)!.body, { PlaybackPositionTicks: 10_000 });
  assert.equal(states.Alice.Played, false);
  await reader.signOut();
  const before = requests.length;
  await assert.rejects(reader.reportBookProgress(id, { page: 1 }), /unauthorized/);
  assert.equal(requests.length, before);
});
