import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createServer, type IncomingMessage } from 'node:http';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  buildDiscoveredSourcePlugins, canReportPlaybackToSlot, createConnectionSlot,
  mergeCatalogEntries, resolveStreamDeliveryRoute, sortByLatestRelease,
} from '../../packages/host-core/src/index.ts';
import {
  createMemoryBackend, createScopedStorage, resolveSchemaText, validatePluginManifest, validateUiSchema,
  type SourcePlugin,
} from '../../packages/plugin-sdk/src/index.ts';
import { connectSource as connectEmbySource, playbackTypes as embyTypes } from '../../packages/plugins/source-emby/catalog.mjs';
import { connectSource as connectJellyfinSource, playbackTypes as jfTypes } from '../../packages/plugins/source-jellyfin/catalog.mjs';
import { connectSource as connectMmSource, playbackTypes as mmTypes } from '../../packages/plugins/source-mediamanager/catalog.mjs';
import { connectSource as connectTmdbSource } from '../../packages/plugins/source-tmdb/catalog.mjs';
import {
  ClientMediaStore, initializeSchema, type SqlExecutor, type SqlRow, type SqlValue,
} from '../../packages/sqlite-engine/src/index.ts';

// Compile-time check: all 4 first-party source plugins must conform to SourcePlugin['connect'] (H-34).
const _verifiedSourceConnectors: readonly SourcePlugin['connect'][] = [
  connectMmSource,
  connectJellyfinSource,
  connectEmbySource,
  connectTmdbSource,
];
void _verifiedSourceConnectors;

function nodeSqliteAdapter(db: DatabaseSync): SqlExecutor {
  return {
    exec(sql) { db.exec(sql); },
    query(sql, params: readonly SqlValue[] = []) { return db.prepare(sql).all(...params) as SqlRow[]; },
    run(sql, params: readonly SqlValue[] = []) { db.prepare(sql).run(...params); },
  };
}

async function readJson(req: IncomingMessage) {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  return chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown> : undefined;
}

async function listen(t: test.TestContext, server: ReturnType<typeof createServer>) {
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); return new Promise<void>(resolve => server.close(() => resolve())); });
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  return `http://127.0.0.1:${address.port}`;
}

test('H-28 & M-31: SQLite deleteConnectionSlot atomically wipes plugin_storage, listCachedMedia hides expired, and equal-ts synced never clobbers unsynced', async t => {
  const raw = new DatabaseSync(':memory:');
  t.after(() => raw.close());
  const db = nodeSqliteAdapter(raw);
  const schema = await readFile(fileURLToPath(new URL('../../packages/sqlite-engine/schema/schema.sql', import.meta.url)), 'utf8');
  await initializeSchema(db, schema);

  let clock = 1000;
  const store = new ClientMediaStore(db, () => clock);

  const slot1 = createConnectionSlot({
    slotId: 'slot-1', pluginId: 'source-plugin-a', serverId: 's1', serverName: 'S1', deviceId: 'd1', capabilities: ['playback'],
  });
  const slot2 = createConnectionSlot({
    slotId: 'slot-2', pluginId: 'source-plugin-a', serverId: 's2', serverName: 'S2', deviceId: 'd2', capabilities: ['playback'],
  });
  await store.upsertConnectionSlot(slot1, 0);
  await store.upsertConnectionSlot(slot2, 1);

  const pref1 = store.scopedPluginStorage('source-plugin-a', 'slot-1');
  const pref2 = store.scopedPluginStorage('source-plugin-a', 'slot-2');
  await pref1.set('language', 'en');
  await pref2.set('language', 'en');

  // H-28: deleting slot-1 removes slot-1 plugin_storage while keeping slot-2 intact.
  await store.deleteConnectionSlot('slot-1');
  assert.deepEqual((await store.listConnectionSlots()).map(s => s.slotId), ['slot-2']);
  assert.equal(await pref1.get('language'), null);
  assert.equal(await pref2.get('language'), 'en');

  // M-31 TTL filtering: clock=1000, cachedAt=100+ttl=100 expired, cachedAt=990+ttl=100 fresh.
  await store.upsertCachedMedia({
    slotId: 'slot-2', domain: 'movie', itemId: 'expired-1', title: 'Expired',
    providerIds: {}, payload: {}, cachedAt: 100, ttlMs: 100,
  });
  await store.upsertCachedMedia({
    slotId: 'slot-2', domain: 'movie', itemId: 'fresh-1', title: 'Fresh',
    providerIds: {}, payload: {}, cachedAt: 990, ttlMs: 100,
  });
  assert.deepEqual((await store.listCachedMedia('movie')).map(r => r.itemId), ['fresh-1']);
  const allWithStale = await store.listCachedMedia('movie', { includeExpired: true });
  assert.equal(allWithStale.length, 2);
  assert.equal(allWithStale.find(r => r.itemId === 'expired-1')?.stale, true);
  assert.equal(allWithStale.find(r => r.itemId === 'fresh-1')?.stale, false);

  // M-31 equal timestamp: synced record must NOT overwrite unsynced local progress.
  await store.upsertWatchProgress({
    slotId: 'slot-2', itemId: 'm1', mediaSourceId: 'v1',
    positionSeconds: 30, durationSeconds: 120, played: false, synced: false, updatedAt: 5000,
  });
  await store.upsertWatchProgress({
    slotId: 'slot-2', itemId: 'm1', mediaSourceId: 'v1',
    positionSeconds: 10, durationSeconds: 120, played: false, synced: true, updatedAt: 5000,
  });
  const saved = await store.getWatchProgress('slot-2', 'm1', 'v1');
  assert.equal(saved?.positionSeconds, 30);
  assert.equal(saved?.synced, false);

  // Reject non-finite progress values (L-12).
  await assert.rejects(store.upsertWatchProgress({
    slotId: 'slot-2', itemId: 'm1', mediaSourceId: 'v1',
    positionSeconds: Number.NaN, durationSeconds: 120, played: false, synced: false, updatedAt: 6000,
  }));
});

test('H-32: cross-source mergeCatalogEntries is order-independent for overlapping ProviderIds and accurate on totalCountKnown', () => {
  const a = { slotId: 's1', itemId: 'a', domain: 'movie' as const, playable: true, title: 'A', providerIds: { tmdb: '10' } };
  const b = { slotId: 's2', itemId: 'b', domain: 'movie' as const, playable: true, title: 'B', providerIds: { tmdb: '10', imdb: 'tt10' } };
  const c = { slotId: 's3', itemId: 'c', domain: 'movie' as const, playable: true, title: 'C', providerIds: { imdb: 'tt10', tvdb: '20' } };
  const d = { slotId: 's4', itemId: 'd', domain: 'movie' as const, playable: true, title: 'D', providerIds: { tvdb: '20', anilist: '30' } };

  const order1 = mergeCatalogEntries([a, b, c, d]);
  const order2 = mergeCatalogEntries([a, d, b, c]);
  const order3 = mergeCatalogEntries([d, c, b, a]);
  assert.equal(order1.groups.length, 1);
  assert.equal(order2.groups.length, 1);
  assert.equal(order3.groups.length, 1);
  assert.equal(order1.groups[0]?.key, order2.groups[0]?.key);
  assert.deepEqual(order1.groups[0]?.providerIds, { tmdb: '10', imdb: 'tt10', tvdb: '20', anilist: '30' });

  // Duplicate inputs from same slot are deduplicated; partial failure / multiple slots clear totalCountKnown.
  const deduped = mergeCatalogEntries([a, a], { participatingSlotCount: 2, hasPartialFailure: false });
  assert.equal(deduped.groups.length, 1);
  assert.equal(deduped.groups[0]?.sources.length, 1);
  assert.equal(deduped.totalCountKnown, false);
});

test('H-30: TMDB unified connectSource handles trailing colons, real pagination, release date cap, and details()', async t => {
  const seenUrls: URL[] = [];
  const baseUrl = await listen(t, createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    seenUrls.push(url);
    const json = (v: unknown) => res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(v));
    if (url.pathname === '/3/discover/movie') {
      const page = Number(url.searchParams.get('page') ?? '1');
      json({
        total_pages: 2,
        results: [{ id: page === 1 ? 101 : 102, title: `Discover Page ${page}`, release_date: '2026-01-01', overview: '' }],
      });
      return;
    }
    if (url.pathname === '/3/search/movie') {
      const q = url.searchParams.get('query') ?? '';
      json({ total_pages: 2, results: [{ id: 201, title: `Found ${q}`, release_date: '2025-01-01', overview: '' }] });
      return;
    }
    if (url.pathname === '/3/tv/201') {
      json({ id: 201, name: 'A series', last_air_date: '2025-05-01', external_ids: { tvdb_id: 205 } });
      return;
    }
    if (url.pathname === '/3/movie/201') {
      json({ id: 201, title: 'Star Trek: Detail', release_date: '2025-01-01', overview: 'Full overview', external_ids: { imdb_id: 'tt0201' } });
      return;
    }
    res.writeHead(404).end();
  }));

  const storage = createScopedStorage(createMemoryBackend(), 'source-tmdb', 'tmdb-1');
  const session = await connectTmdbSource(
    { apiToken: 'tok', baseUrl: `${baseUrl}/3` },
    { deviceId: 'dev', appVersion: '1.0.0', locale: 'en-US', storage },
  );

  // Discover sends primary_release_date.lte upper bound and returns non-null next cursor for page 1 of 2.
  const discoverReq = seenUrls.find(u => u.pathname === '/3/discover/movie');
  assert.ok(discoverReq?.searchParams.get('primary_release_date.lte'));

  const page1 = await session.browseMovies!('', 0);
  assert.equal(page1.entries[0]?.title, 'Discover Page 1');
  assert.notEqual(page1.next, null);
  const page2 = await session.browseMovies!('', page1.next!);
  assert.equal(page2.entries[0]?.title, 'Discover Page 2');
  assert.equal(page2.next, null);

  // Trailing colon query does NOT throw Invalid storage key.
  const colonSearch = await session.browseMovies!('Star Trek:', 0);
  assert.equal(colonSearch.entries[0]?.id, '201');
  assert.notEqual(colonSearch.next, null);

  // Unified session exposes details() with external provider IDs.
  // Both entry points share a pending movie request, but revisiting must fetch fresh metadata.
  const [detail, sameMovie] = await Promise.all([session.details!('201'), session.catalogDetails!('movie', '201')]);
  assert.equal(detail.title, 'Star Trek: Detail');
  assert.equal(sameMovie.title, detail.title);
  assert.equal(seenUrls.filter(url => url.pathname === '/3/movie/201').length, 1);
  assert.equal(detail.providerIds?.imdb, 'tt0201');
  const series = await session.catalogDetails!('series', '201');
  assert.equal(series.title, 'A series');
  assert.equal(series.providerIds?.tvdb, '205');
  assert.equal((await session.catalogDetails!('movie', '201')).title, 'Star Trek: Detail');
  assert.equal(seenUrls.filter(url => url.pathname === '/3/movie/201').length, 2);
  await session.signOut();
});

test('H-31, H-33, H-34, M-26: reverse-proxy URL dedup, Jellyfin/Emby codec cross-check & external subtitles, and MM subtitle flags + Overview', async t => {
  const userId = '1'.repeat(32);
  const token = '2'.repeat(32);
  const itemId = 'a'.repeat(32);
  const seenFields: string[] = [];
  const deliveryRoutes: string[] = [];

  const mmUrl = await listen(t, createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    await readJson(req);
    const json = (v: unknown) => res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(v));
    if (url.pathname === '/sub/Users/AuthenticateByName') { json({ ServerId: 'mm', AccessToken: token, User: { Id: userId, Name: 'U' } }); return; }
    if (url.pathname === `/sub/Users/${userId}/Items`) {
      seenFields.push(url.searchParams.get('Fields') ?? '');
      json({ Items: [{ Id: itemId, Type: 'Movie', Name: 'Film', Overview: 'Plot summary', ImageTags: { Primary: 'tag1' } }], TotalRecordCount: 1 });
      return;
    }
    if (url.pathname === `/sub/Items/${itemId}/PlaybackInfo`) {
      json({
        PlaySessionId: 'f'.repeat(32),
        MediaSources: [{
          Id: itemId, Container: 'mp4', SupportsDirectPlay: true, SupportsTranscoding: true,
          MediaStreams: [
            { Type: 'Video', Index: 0, Codec: 'h264' },
            { Type: 'Audio', Index: 1, Codec: 'aac', IsDefault: true },
            { Type: 'Subtitle', Index: 2, Codec: 'srt', IsExternal: true, IsDefault: true, IsForced: true, DeliveryMethod: 'External',
              DeliveryUrl: `/sub/Videos/${itemId}/${itemId}/Subtitles/2/0/Stream.srt?ApiKey=${token}` },
          ],
        }],
      });
      return;
    }
    if (url.pathname === `/sub/Videos/${itemId}/stream` && req.method === 'HEAD') {
      const delivery = url.searchParams.get('streamDelivery') ?? '';
      deliveryRoutes.push(delivery);
      assert.equal(url.searchParams.get('ApiKey'), token);
      if (delivery === 'auto') { res.writeHead(403).end(); return; }
      res.writeHead(200, { 'X-Stream-Strip-Mode': 'redirect-proxy' }).end();
      return;
    }
    if (url.pathname.startsWith('/sub/Sessions/')) { res.writeHead(204).end(); return; }
    res.writeHead(404).end();
  }));

  const mm = await connectMmSource(
    { address: `${mmUrl}/sub`, username: 'U', password: '' },
    { deviceId: 'd'.repeat(32), appVersion: '1', locale: 'en-US', storage: createScopedStorage(createMemoryBackend(), 'source-mediamanager', 'mm-1') },
  );
  const mmPage = await mm.browseMovies!('', 0);
  assert.ok(seenFields[0]?.includes('Overview'));
  assert.equal(mmPage.entries[0]?.overview, 'Plot summary');
  assert.ok(mmPage.entries[0]?.posterUrl?.includes('/sub/Items/'));
  const mmStream = await mm.prepare!(itemId, 0, mmTypes, false);
  assert.deepEqual(deliveryRoutes, ['auto', 'proxy']);
  assert.equal(new URL(mmStream.url).searchParams.get('streamDelivery'), 'proxy');
  assert.ok('fallbackUrl' in mmStream && mmStream.fallbackUrl);
  assert.equal(new URL(mmStream.fallbackUrl).searchParams.get('streamDelivery'), 'server');
  assert.ok('streamStripStats' in mmStream);
  assert.deepEqual(mmStream.streamStripStats, { deliveryMode: 'redirect-proxy' });
  // H-31: already-prefixed /sub/... must NOT become /sub/sub/...
  assert.ok(!mmStream.externalSubtitles[0]?.url.includes('/sub/sub/'));
  // H-34: isDefault and isForced preserved accurately.
  assert.equal(mmStream.externalSubtitles[0]?.isDefault, true);
  assert.equal(mmStream.externalSubtitles[0]?.isForced, true);
  await mm.signOut();

  // Emby reverse-proxy prefix (/proxy/emby/) + HEVC direct-play cross-check -> transcode fallback + external subtitle!
  const embyUrl = await listen(t, createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    await readJson(req);
    const json = (v: unknown) => res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(v));
    if (url.pathname === '/proxy/emby/Users/AuthenticateByName') { json({ ServerId: 'emby', AccessToken: 'etok', User: { Id: 'u1', Name: 'E' } }); return; }
    if (url.pathname === '/proxy/emby/Items/m1/PlaybackInfo') {
      json({
        PlaySessionId: 'esess',
        MediaSources: [{
          Id: 'src1', Container: 'mkv', Bitrate: 12000000, SupportsDirectPlay: true, SupportsTranscoding: true,
          TranscodingSubProtocol: 'hls', TranscodingUrl: '/emby/videos/m1/master.m3u8?PlaySessionId=esess',
          MediaStreams: [
            { Type: 'Video', Index: 0, Codec: 'hevc' },
            { Type: 'Audio', Index: 1, Codec: 'aac', IsDefault: true },
            { Type: 'Subtitle', Index: 2, Codec: 'vtt', IsExternal: true, IsDefault: false, IsForced: true, DeliveryMethod: 'External',
              DeliveryUrl: '/emby/Videos/m1/src1/Subtitles/2/0/Stream.vtt' },
          ],
        }],
      });
      return;
    }
    if (url.pathname.startsWith('/proxy/emby/Sessions/') || url.pathname === '/proxy/emby/Videos/ActiveEncodings') { res.writeHead(204).end(); return; }
    res.writeHead(404).end();
  }));

  const emby = await connectEmbySource(
    { address: `${embyUrl}/proxy`, username: 'E', password: '' },
    { deviceId: 'dev', appVersion: '1', locale: 'en-US', storage: createScopedStorage(createMemoryBackend(), 'source-emby', 'e1') },
  );
  // Without decoder, HEVC cannot direct-play even if server sets SupportsDirectPlay: true -> falls back to HLS transcode under /proxy/emby/.
  const embyStream = await emby.prepare!('m1', 0, embyTypes, false);
  assert.equal(embyStream.playMethod, 'Transcode');
  assert.ok(embyStream.url.startsWith(`${embyUrl}/proxy/emby/videos/m1/master.m3u8`));
  assert.equal(embyStream.externalSubtitles.length, 1);
  assert.equal(embyStream.externalSubtitles[0]?.isForced, true);
  assert.ok(embyStream.qualities.length > 1);
  await emby.signOut();

  // Jellyfin external subtitle & quality check via uniform connectSource.
  const jfUrl = await listen(t, createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    await readJson(req);
    const json = (v: unknown) => res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(v));
    if (url.pathname === '/Users/AuthenticateByName') { json({ ServerId: 'jf', AccessToken: token, User: { Id: userId, Name: 'J' } }); return; }
    if (url.pathname === `/Items/${itemId}/PlaybackInfo`) {
      json({
        PlaySessionId: 'e'.repeat(32),
        MediaSources: [{
          Id: itemId, Container: 'mp4', Bitrate: 15000000, SupportsDirectPlay: true, SupportsTranscoding: true,
          MediaStreams: [
            { Type: 'Video', Index: 0, Codec: 'h264' },
            { Type: 'Audio', Index: 1, Codec: 'aac', IsDefault: true },
            { Type: 'Subtitle', Index: 2, Codec: 'ass', IsExternal: true, IsDefault: true, IsForced: false, DeliveryMethod: 'External',
              DeliveryUrl: `/Videos/${itemId}/${itemId}/Subtitles/2/0/Stream.ass` },
          ],
        }],
      });
      return;
    }
    if (url.pathname.startsWith('/Sessions/')) { res.writeHead(204).end(); return; }
    res.writeHead(404).end();
  }));
  const jf = await connectJellyfinSource(
    { address: jfUrl, username: 'J', password: '' },
    { deviceId: 'd'.repeat(32), appVersion: '1', locale: 'en-US', storage: createScopedStorage(createMemoryBackend(), 'source-jellyfin', 'jf1') },
  );
  const jfStream = await jf.prepare!(itemId, 0, jfTypes, false);
  assert.equal(jfStream.playMethod, 'DirectPlay');
  assert.equal(jfStream.externalSubtitles[0]?.isDefault, true);
  assert.ok(jfStream.qualities.some(q => q.original) && jfStream.qualities.length > 1);
  await jf.signOut();
});

test('H-27, H-29, M-28, M-29: path normalization, URL parse safety, script fallback, duplicate ID rejection & capability gating', () => {
  // H-29: .. traversal cannot match /media/cloud; unparseable upstream URL downgrades conservatively to server.
  const rules = [{ pathPrefix: '/media/cloud', mode: 'redirect-302' as const }];
  assert.equal(resolveStreamDeliveryRoute({ virtualPath: '/media/cloud/../private/a.mkv', rules, requireCors: false }).mode, 'server');
  assert.deepEqual(
    resolveStreamDeliveryRoute({ virtualPath: '/media/cloud/a.mkv', rules, upstreamUrl: 'not a url', requireCors: false }),
    { mode: 'server', matchedPrefix: '/media/cloud', downgradedReason: 'invalid-url' },
  );

  // M-28: metadata-only slot cannot report playback; invalid locale falls back safely; future episode on aired series doesn't hide series.
  const metaSlot = createConnectionSlot({ slotId: 'meta', pluginId: 'source-meta', serverId: 'm', serverName: 'M', deviceId: 'd', capabilities: ['metadata'] });
  assert.equal(canReportPlaybackToSlot('meta', metaSlot), false);
  const sorted = sortByLatestRelease([
    { domain: 'series' as const, title: 'Aired Show', premiereDate: '2024-01-01', latestEpisodeAiredAt: '2099-01-01' },
  ], { nowMs: Date.parse('2026-12-08T00:00:00Z'), excludeUnreleased: true, locale: 'invalid__locale' });
  assert.equal(sorted.length, 1);

  // M-29: validate options, i18n map, BCP-47 script subtag fallback, duplicate ID rejection & host capability gating.
  assert.equal(validateUiSchema({
    version: 1, sections: [{ id: 's', title: 'S', fields: [{ id: 'f', kind: 'select', label: 'F', options: [{ value: '', label: 'Bad' }] }] }],
  }).valid, false);
  assert.equal(validateUiSchema({
    version: 1, sections: [{ id: 's', title: 'S', fields: [{ id: 'f', kind: 'text', label: 'F' }] }], i18n: { en: { k: 123 } },
  }).valid, false);
  assert.equal(resolveSchemaText({
    version: 1, sections: [], i18n: { 'zh-Hans': { title: '简体' }, zh: { title: '中文' } },
  }, 'title', 'Fallback', 'zh-Hans-SG'), '简体');

  const manifestA = { id: 'source-dup', name: 'A', version: '1.0.0', slot: 'source', entry: 'a.mjs', requiredHostCapabilities: ['webgl2'] };
  const manifestB = { id: 'source-dup', name: 'B', version: '1.0.0', slot: 'source', entry: 'b.mjs' };
  const manifestGpu = { id: 'source-gpu', name: 'G', version: '1.0.0', slot: 'source', entry: 'g.mjs', requiredHostCapabilities: ['vulkanFp16'] };
  const discovered = buildDiscoveredSourcePlugins([
    { manifest: manifestA, loadModule: async () => ({}) },
    { manifest: manifestB, loadModule: async () => ({}) },
    { manifest: manifestGpu, loadModule: async () => ({}) },
  ], { availableHostCapabilities: new Set(['webgl2']) });
  assert.deepEqual(discovered.map(p => p.manifest.id), ['source-dup']);

  // H-27: URI schemes & query params rejected in manifest paths.
  assert.equal(validatePluginManifest({ id: 'p-1', name: 'P', version: '1.0.0', slot: 'source', entry: 'file:///a.mjs' }).valid, false);
  assert.equal(validatePluginManifest({ id: 'p-2', name: 'P', version: '1.0.0', slot: 'source', entry: 'a.mjs?x=1' }).valid, false);
});

test('H-39, H-35, L-03: multi-slot signOut continues past offline slot, disabling plugin disconnects its slots, and merged browse paginates', async () => {
  const { createLibraryHub } = await import('../../packages/app-state/src/library.ts');
  let slot2SignedOut = false;
  const seenOffsets: number[] = [];
  const seenLocales: string[] = [];

  const offlinePlugin: SourcePlugin = {
    manifest: { id: 'source-offline-a', name: 'Offline A', version: '1.0.0', slot: 'source', entry: 'a.mjs', sourceCapabilities: ['catalog', 'playback'] },
    async connect(_values, ctx) {
      seenLocales.push(ctx.locale);
      return {
        serverId: 's1', serverName: 'Offline S1', playable: true,
        async browseMovies(_s, offset) {
          seenOffsets.push(offset);
          return { entries: [{ id: `m-${offset}`, title: `A-${offset}`, overview: '', duration: 60, position: 0 }], next: offset === 0 ? 40 : null };
        },
        async signOut() { throw new Error('offline'); },
      };
    },
  };
  const healthyPlugin: SourcePlugin = {
    manifest: { id: 'source-healthy-b', name: 'Healthy B', version: '1.0.0', slot: 'source', entry: 'b.mjs', sourceCapabilities: ['catalog', 'playback'] },
    async connect(_values, ctx) {
      seenLocales.push(ctx.locale);
      return {
        serverId: 's2', serverName: 'Healthy S2', playable: true,
        async browseMovies() { return { entries: [], next: null }; },
        async signOut() { slot2SignedOut = true; },
      };
    },
  };

  const hub = createLibraryHub([offlinePlugin, healthyPlugin], '1.0.0');
  await hub.setLocale('ja-JP');
  await hub.connectSlot({ pluginId: 'source-offline-a', values: {}, deviceId: 'd1' });
  await hub.connectSlot({ pluginId: 'source-healthy-b', values: {}, deviceId: 'd2' });
  assert.deepEqual(seenLocales, ['ja-JP', 'ja-JP']);

  // H-35: merged browse passes offset and returns nextOffset.
  const page1 = await hub.browseMerged('movie', '', { offset: 0 });
  assert.equal(page1.nextOffset, 40);
  const page2 = await hub.browseMerged('movie', '', { offset: 40 });
  assert.equal(page2.nextOffset, null);
  assert.deepEqual(seenOffsets, [0, 40]);

  // H-39: offline slot throwing in signOut MUST NOT prevent second slot from signing out!
  await hub.signOut();
  assert.equal(slot2SignedOut, true);
  assert.equal((await hub.listSlots()).slots.length, 0);

  // H-35: disabling an active plugin disconnects its connected slots.
  slot2SignedOut = false;
  await hub.connectSlot({ pluginId: 'source-healthy-b', values: {}, deviceId: 'd2' });
  await hub.setPluginEnabled('source-healthy-b', false);
  assert.equal(slot2SignedOut, true);
  assert.equal((await hub.listSlots()).slots.length, 0);
});

test('H-36, H-38, M-35, M-38, L-02: font byte budgets, remote MKV Range fonts, WebVTT entities, WebM AV1 / MOV mp4a v1, and VobSub .5 fraction', async t => {
  const { readRemoteSubtitleFonts, readSubtitleFontFaces } = await import('../../packages/libmedia-custom/src/subtitle-fonts.ts');
  const { parseWebVttCues } = await import('../../packages/libmedia-custom/src/subtitle-text.ts');
  const { inspectLocalMedia } = await import('../../packages/libmedia-custom/src/local-media.ts');
  const { vobSubTiming } = await import('../../packages/libmedia-custom/src/vobsub-index.ts');

  // H-36: font budget rejects oversized input immediately.
  assert.throws(() => readSubtitleFontFaces(new Uint8Array(1024), 512), /budget/i);

  // H-38: remote MKV font attachment fetched via HTTP Range 206.
  const payload = Buffer.from('0123456789ABCDEFfontbytesXXXX');
  const rangeServer = await listen(t, createServer((req, res) => {
    const range = req.headers.range;
    if (range === 'bytes=16-24') {
      const slice = payload.subarray(16, 25);
      res.writeHead(206, { 'Content-Range': `bytes 16-24/${payload.length}`, 'Content-Length': slice.length }).end(slice);
      return;
    }
    res.writeHead(200).end(payload);
  }));
  const fonts = await readRemoteSubtitleFonts(
    rangeServer + '/movie.mkv',
    [{ mediaType: 'Attachment', metadata: { attachmentOffset: 16, attachmentLength: 9 } }],
    new AbortController().signal,
  );
  assert.equal(fonts.length, 1);
  assert.equal(Buffer.from(fonts[0]!).toString('utf8'), 'fontbytes');

  // M-35: WebVTT decodes HTML entities after stripping tags.
  const cues = parseWebVttCues('WEBVTT\n\n00:00:01.000 --> 00:00:03.000\n<i>Tom &amp; Jerry &lt;3&gt; &#39;ok&#39;</i>\n');
  assert.equal(cues[0]?.text, "Tom & Jerry <3> 'ok'");

  // L-02: VobSub decimal .5 means 500ms while colon :005 means 5ms.
  const timed = vobSubTiming('delay: +00:00:01.5\nid: en, index: 0\ntimestamp: 00:00:00:005, filepos: 00000000\n');
  assert.equal(timed.origin, 1505);

  // M-38: Legacy QuickTime MOV (moov without ftyp) with mp4a version 1 + wave->esds.
  const box = (type: string, ...parts: Buffer[]) => {
    const body = Buffer.concat(parts), head = Buffer.alloc(8);
    head.writeUInt32BE(body.length + 8); head.write(type, 4, 'ascii');
    return Buffer.concat([head, body]);
  };
  const v1Header = Buffer.alloc(44);
  v1Header.writeUInt16BE(1, 8); // AudioSampleEntry version 1
  const esds = box('esds', Buffer.alloc(4), Buffer.from([3, 22, 0, 1, 0, 4, 17, 0x40]), Buffer.alloc(12), Buffer.from([5, 2, 0x12, 0x10]));
  const mp4aV1 = box('mp4a', v1Header, box('wave', esds));
  const stsdCount = Buffer.alloc(8); stsdCount.writeUInt32BE(1, 4);
  const mov = box('moov', box('trak', box('mdia',
    box('hdlr', Buffer.alloc(8), Buffer.from('soun')),
    box('minf', box('stbl', box('stsd', stsdCount, mp4aV1))))));
  const probedMov = await inspectLocalMedia(new Blob([mov]));
  assert.equal(probedMov?.contentType, 'audio/mp4; codecs="mp4a.40.2"');

  // M-38: WebM V_AV1 extracts full av01.P.LLT.DD string from CodecPrivate.
  const ebml = (id: number, ...parts: Buffer[]) => {
    const body = Buffer.concat(parts), tag = Buffer.alloc(Math.ceil((32 - Math.clz32(id)) / 8));
    tag.writeUIntBE(id, 0, tag.length);
    const size = Buffer.from([0x80 | body.length]);
    return Buffer.concat([tag, size, body]);
  };
  const av1Track = ebml(0xae, ebml(0x83, Buffer.from([1])), ebml(0x86, Buffer.from('V_AV1')), ebml(0x63a2, Buffer.from([0x81, 0x04, 0x0c, 0x00])));
  const webmAv1 = Buffer.concat([ebml(0x1a45dfa3, ebml(0x4282, Buffer.from('webm'))), Buffer.from([0x18, 0x53, 0x80, 0x67, 0xff]), ebml(0x1654ae6b, av1Track)]);
  const probedWebm = await inspectLocalMedia(new Blob([webmAv1]));
  assert.equal(probedWebm?.contentType, 'video/webm; codecs="av01.0.04M.08"');
});

test('M-43: Emby HLS transcode negotiation, quality ladder and ActiveEncodings teardown under reverse-proxy subpath', async t => {
  const { connectSource: connectEmby } = await import('../../packages/plugins/source-emby/catalog.mjs');
  let deletedSession: string | null = null;
  let lastMaxBitrate: number | undefined;
  const server = await listen(t, createServer(async (req, res) => {
    const url = new URL(req.url!, 'http://localhost');
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : undefined;
    const json = (status: number, data: unknown) => res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(data));
    if (url.pathname === '/proxy/emby/Users/AuthenticateByName') {
      json(200, { User: { Id: 'u1', Name: 'EmbyUser' }, AccessToken: 'emby-tok', ServerId: 'emby-srv' });
      return;
    }
    if (url.pathname === '/proxy/emby/Items/vid1/PlaybackInfo') {
      lastMaxBitrate = Number(url.searchParams.get('MaxStreamingBitrate'));
      assert.equal(body?.DeviceProfile?.MaxStreamingBitrate, lastMaxBitrate);
      const directAllowed = url.searchParams.get('EnableDirectPlay') !== 'false';
      json(200, {
        PlaySessionId: 'emby-ps-42',
        MediaSources: [{
          Id: 'src-emby-1', Container: 'mkv', Bitrate: 10_000_000,
          SupportsDirectPlay: directAllowed, SupportsTranscoding: true,
          TranscodingSubProtocol: 'hls',
          TranscodingUrl: '/emby/videos/vid1/master.m3u8?PlaySessionId=emby-ps-42&TranscodeReasons=ContainerBitrateExceedsLimit&api_key=emby-tok',
          MediaStreams: [
            { Type: 'Video', Index: 0, Codec: 'hevc', Profile: 'Main 10' },
            { Type: 'Audio', Index: 1, Codec: 'dts', IsDefault: true },
          ],
        }],
      });
      return;
    }
    if (req.method === 'DELETE' && url.pathname === '/proxy/emby/Videos/ActiveEncodings') {
      deletedSession = url.searchParams.get('PlaySessionId') ?? url.searchParams.get('playSessionId');
      res.writeHead(204).end();
      return;
    }
    if (url.pathname.startsWith('/proxy/emby/Sessions/')) {
      res.writeHead(204).end();
      return;
    }
    json(404, {});
  }));

  const session = await connectEmby(
    { address: server + '/proxy', username: 'EmbyUser', password: '' },
    { deviceId: 'emby-dev', appVersion: '1.0.0', locale: 'en-US', storage: createScopedStorage(createMemoryBackend(), 'source-emby', 'slot-emby-tc') },
  );
  const plan = await session.prepare!('vid1', 0, embyTypes, false, {
    mediaSourceId: 'src-emby-1',
    qualityId: 'bitrate:4000000',
  });
  assert.equal(lastMaxBitrate, 4_000_000);
  assert.equal(plan.playMethod, 'Transcode');
  assert.equal(plan.url, server + '/proxy/emby/videos/vid1/master.m3u8?PlaySessionId=emby-ps-42&TranscodeReasons=ContainerBitrateExceedsLimit&api_key=emby-tok');
  assert.ok(plan.qualities.length >= 3);
  await session.update!(plan.id, 'stop', 12, true);
  assert.equal(deletedSession, 'emby-ps-42');
  await session.signOut();
});
