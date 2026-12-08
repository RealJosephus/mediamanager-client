import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createServer, type IncomingMessage } from 'node:http';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { mergeCatalogEntries, resolveCardPresentation, resolveDetailTarget } from '../../packages/host-core/src/index.ts';
import { createMemoryBackend, createScopedStorage, validatePluginManifest } from '../../packages/plugin-sdk/src/index.ts';
import { connectEmby, playbackTypes as embyTypes } from '../../packages/plugins/source-emby/catalog.mjs';
import { connectJellyfin, playbackTypes as jfTypes } from '../../packages/plugins/source-jellyfin/catalog.mjs';
import { createTmdbSource } from '../../packages/plugins/source-tmdb/catalog.mjs';

async function readJson(req: IncomingMessage) {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  return chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown> : undefined;
}

test('all built-in source plugin manifests pass strict portable validation', async () => {
  for (const id of ['source-mediamanager', 'source-jellyfin', 'source-emby', 'source-tmdb']) {
    const path = fileURLToPath(new URL(`../../packages/plugins/${id}/manifest.json`, import.meta.url));
    const parsed = JSON.parse(await readFile(path, 'utf8'));
    const result = validatePluginManifest(parsed);
    assert.equal(result.valid, true, `${id} manifest invalid: ${result.valid ? '' : result.errors.join('; ')}`);
    if (id === 'source-tmdb') {
      assert.equal(parsed.defaultEnabled, false);
      assert.deepEqual(parsed.sourceCapabilities, ['catalog', 'metadata', 'search']);
    }
  }
});

test('source-jellyfin maintains strict official single-server stealth headers and playback lifecycle', async t => {
  const userId = '1'.repeat(32);
  const token = '2'.repeat(32);
  const movieId = 'a'.repeat(32);
  const deviceId = 'd'.repeat(32);
  const seen: { method: string; url: string; headers: Record<string, string | string[] | undefined> }[] = [];

  const server = createServer(async (req, res) => {
    seen.push({ method: req.method ?? 'GET', url: req.url ?? '/', headers: req.headers });
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    await readJson(req);
    const json = (status: number, value: unknown) => res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(value));
    if (url.pathname === '/Users/AuthenticateByName') {
      json(200, { ServerId: 'jf-srv', AccessToken: token, User: { Id: userId, Name: 'JF User' } });
      return;
    }
    if (url.pathname === `/Users/${userId}/Items`) {
      json(200, {
        Items: [{ Id: movieId, Type: 'Movie', Name: 'Stealth Film', ProductionYear: 2026, PremiereDate: '2026-05-01',
          ProviderIds: { Tmdb: '4242', Imdb: 'TT0004242' } }],
        TotalRecordCount: 1,
      });
      return;
    }
    if (url.pathname === `/Items/${movieId}/PlaybackInfo`) {
      json(200, {
        PlaySessionId: 'f'.repeat(32),
        MediaSources: [{ Id: movieId, SupportsDirectPlay: false, SupportsTranscoding: true, TranscodingSubProtocol: 'hls',
          TranscodingUrl: `/videos/${movieId}/master.m3u8?ApiKey=${token}` }],
      });
      return;
    }
    if (url.pathname.startsWith('/Sessions/') || url.pathname === '/Videos/ActiveEncodings') {
      res.writeHead(204).end();
      return;
    }
    json(404, {});
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); return new Promise<void>(resolve => server.close(() => resolve())); });
  const address = server.address();
  assert.ok(address && typeof address === 'object');

  const jf = await connectJellyfin({
    address: `http://127.0.0.1:${address.port}`, username: 'JF User', password: 'pw', deviceId,
  });
  try {
    const page = await jf.browse('Movie', '', 0);
    assert.deepEqual(page.entries[0]?.providerIds, { tmdb: '4242', imdb: 'tt0004242' });
    const stream = await jf.prepare(movieId, 0, jfTypes, true);
    assert.equal(stream.isHls, true);
    await jf.update(stream.id, 'start', 0, false);
    await jf.update(stream.id, 'stop', 12, true);
  } finally {
    await jf.signOut();
  }

  // Wire-level stealth assertions: zero MediaManager leaks, zero /api/danmu blind probes, standard Jellyfin Web header.
  assert.ok(seen.length >= 6);
  for (const req of seen) {
    const auth = String(req.headers['x-emby-authorization'] ?? '');
    assert.match(auth, /^MediaBrowser Client="Jellyfin Web"/);
    assert.ok(!auth.toLowerCase().includes('mediamanager'), 'Must never leak MediaManager in Jellyfin headers');
    assert.ok(!req.url.toLowerCase().includes('/api/danmu'), 'Must never blindly probe /api/danmu');
  }
  assert.ok(seen.some(req => req.method === 'DELETE' && req.url.startsWith('/Videos/ActiveEncodings?')));
});

test('source-emby normalizes /emby/ base paths and uses standard Emby Web stealth headers', async t => {
  const token = 'embytoken123';
  const userId = 'u-1';
  const movieId = 'item-77';
  const seen: { method: string; url: string; auth: string; tokenHeader: string }[] = [];

  const server = createServer(async (req, res) => {
    seen.push({
      method: req.method ?? 'GET',
      url: req.url ?? '/',
      auth: String(req.headers['x-emby-authorization'] ?? ''),
      tokenHeader: String(req.headers['x-emby-token'] ?? ''),
    });
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    await readJson(req);
    const json = (status: number, value: unknown) => res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(value));
    if (url.pathname === '/emby/Users/AuthenticateByName') {
      json(200, { ServerId: 'emby-srv', AccessToken: token, User: { Id: userId, Name: 'Emby Viewer' } });
      return;
    }
    if (url.pathname === `/emby/Users/${userId}/Items`) {
      json(200, {
        Items: [{ Id: movieId, Type: 'Movie', Name: 'Emby Cut', ProductionYear: 2026, ProviderIds: { Tmdb: '4242' } }],
        TotalRecordCount: 1,
      });
      return;
    }
    if (url.pathname === `/emby/Items/${movieId}/PlaybackInfo`) {
      json(200, {
        PlaySessionId: 'sess-emby-1',
        MediaSources: [{ Id: 'src-1', SupportsDirectPlay: true }],
      });
      return;
    }
    if (url.pathname.startsWith('/emby/Sessions/')) { res.writeHead(204).end(); return; }
    json(404, {});
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); return new Promise<void>(resolve => server.close(() => resolve())); });
  const address = server.address();
  assert.ok(address && typeof address === 'object');

  const emby = await connectEmby({
    address: `http://127.0.0.1:${address.port}`, username: 'Emby Viewer', password: 'pw', deviceId: 'dev-emby',
  });
  try {
    const page = await emby.browse('Movie', '', 0);
    assert.equal(page.entries[0]?.title, 'Emby Cut');
    const stream = await emby.prepare(movieId, 0, embyTypes, false);
    assert.ok(stream.url.includes('/emby/Videos/item-77/stream?'));
    await emby.update(stream.id, 'start', 0, false);
    await emby.update(stream.id, 'stop', 5, true);
  } finally {
    await emby.signOut();
  }

  for (const req of seen) {
    assert.ok(req.url.startsWith('/emby/'));
    assert.match(req.auth, /^MediaBrowser Client="Emby Web"/);
    assert.ok(!req.auth.toLowerCase().includes('mediamanager'));
    assert.ok(!req.auth.toLowerCase().includes('jellyfin'));
  }
  assert.equal(seen[1]?.tokenHeader, token);
});

test('source-tmdb serves stale-while-revalidate cache and composes with playable servers under two-level priority', async t => {
  let hits = 0;
  let clock = 1_000_000;
  let version = 1;

  const server = createServer((req, res) => {
    hits++;
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const json = (value: unknown) => res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(value));
    if (url.pathname === '/3/discover/movie') {
      json({
        total_pages: 1,
        results: [{ id: 4242, title: `TMDB Film v${version}`, release_date: '2026-05-01', poster_path: '/p.jpg', overview: 'TMDB blurb' }],
      });
      return;
    }
    if (url.pathname === '/3/movie/4242') {
      json({
        id: 4242, title: `TMDB Film v${version}`, release_date: '2026-05-01', poster_path: '/p.jpg', overview: 'TMDB detail',
        external_ids: { imdb_id: 'tt0004242' },
      });
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); return new Promise<void>(resolve => server.close(() => resolve())); });
  const address = server.address();
  assert.ok(address && typeof address === 'object');

  const storage = createScopedStorage(createMemoryBackend(), 'source-tmdb', 'tmdb-default');
  const tmdb = createTmdbSource({
    apiToken: 'tmdb-token', baseUrl: `http://127.0.0.1:${address.port}/3`,
    ttlMs: 10_000, storage, now: () => clock,
  });

  const first = await tmdb.discover('movie');
  assert.equal(first.cache, 'miss');
  assert.equal(first.data.entries[0]?.title, 'TMDB Film v1');
  assert.equal(hits, 1);

  // Within TTL: zero network calls.
  clock += 5_000;
  const fresh = await tmdb.discover('movie');
  assert.equal(fresh.cache, 'fresh');
  assert.equal(hits, 1);

  // Past TTL: returns stale immediately and refreshes in background.
  version = 2;
  clock += 10_000;
  const stale = await tmdb.discover('movie');
  assert.equal(stale.cache, 'stale');
  assert.equal(stale.data.entries[0]?.title, 'TMDB Film v1');
  await tmdb.flushRevalidations();
  assert.equal(hits, 2);

  const refreshed = await tmdb.discover('movie');
  assert.equal(refreshed.cache, 'fresh');
  assert.equal(refreshed.data.entries[0]?.title, 'TMDB Film v2');

  // Detail lookup fetches external_ids and composes with a playable server under host-core two-level priority.
  const tmdbDetail = await tmdb.details('movie', '4242');
  const { groups } = mergeCatalogEntries([
    { ...tmdbDetail.data, slotId: 'tmdb-1', itemId: tmdbDetail.data.id },
    { slotId: 'jf-1', itemId: 'jf-item', domain: 'movie', playable: true, title: 'Rough JF Scrape', providerIds: { tmdb: '4242', imdb: 'tt0004242' } },
  ]);
  assert.equal(groups.length, 1);
  assert.equal(resolveCardPresentation(groups[0]!, ['tmdb-1', 'jf-1']).slotId, 'tmdb-1');
  assert.equal(resolveDetailTarget(groups[0]!, ['tmdb-1', 'jf-1']).target.slotId, 'jf-1');
});
