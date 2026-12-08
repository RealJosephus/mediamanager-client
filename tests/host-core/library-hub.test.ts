import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { createServer, type IncomingMessage } from 'node:http';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createLibraryHub } from '../../apps/web/src/library-hub.ts';
import { HOST_PLAYBACK_MIME_TYPES } from '../../apps/web/src/playback-probe.ts';
import { buildDiscoveredSourcePlugins, type RawDiscoveredPlugin } from '../../packages/host-core/src/index.ts';
import { createMemoryBackend, type SourcePlugin } from '../../packages/plugin-sdk/src/index.ts';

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

async function discoverPluginsFromDisk(): Promise<SourcePlugin[]> {
  const root = fileURLToPath(new URL('../../packages/plugins', import.meta.url));
  const dirs = await readdir(root, { withFileTypes: true });
  const raw: RawDiscoveredPlugin[] = [];
  for (const dir of dirs) {
    if (!dir.isDirectory()) continue;
    const manifestPath = join(root, dir.name, 'manifest.json');
    let manifest: Record<string, unknown>;
    try { manifest = JSON.parse(await readFile(manifestPath, 'utf8')); }
    catch { continue; }
    const entry = typeof manifest.entry === 'string' ? manifest.entry : '';
    if (!entry) continue;
    const entryUrl = pathToFileURL(join(root, dir.name, entry)).href;
    raw.push({
      manifest,
      loadModule: () => import(entryUrl),
    });
  }
  return buildDiscoveredSourcePlugins(raw);
}

test('library hub discovers plugins dynamically, enforces defaultEnabled=false, merges with two-level priority and isolates playback reporting', async t => {
  const discovered = await discoverPluginsFromDisk();
  const storageBackend = createMemoryBackend();
  const hub = createLibraryHub(discovered, '0.1.0', { storageBackend });

  // Verify manifest-driven discovery and capability-based ordering without hardcoding names.
  const initialPlugins = await hub.listPlugins();
  assert.equal(initialPlugins.length, 4);
  assert.equal(initialPlugins[0]?.capabilities.includes('crossSourceSyncHub'), true);
  const metadataPlugin = initialPlugins.find(p => !p.playable)!;
  assert.ok(metadataPlugin);
  assert.equal(metadataPlugin.defaultEnabled, false);
  assert.equal(metadataPlugin.enabled, false);

  // Connecting a disabled (defaultEnabled: false) plugin must be rejected until explicitly enabled.
  await assert.rejects(
    hub.connectSlot({ pluginId: metadataPlugin.id, values: { apiToken: 'tok' }, deviceId: 'dev-meta' }),
    /forbidden/,
  );

  const mmUser = '1'.repeat(32), mmToken = 'a'.repeat(32), mmMovie = '2'.repeat(32), mmHidden = '5'.repeat(32);
  const jfUser = '3'.repeat(32), jfToken = 'b'.repeat(32), jfMovie = '4'.repeat(32);
  const mmPlaybackCalls: string[] = [];
  const jfPlaybackCalls: string[] = [];
  const jfAuthHeaders: string[] = [];
  let jfLoggedOut = false;

  const mmUrl = await listen(t, createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    await readJson(req);
    const json = (status: number, value: unknown) => res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(value));
    if (url.pathname === '/Users/AuthenticateByName') {
      json(200, { ServerId: 'mm-srv', User: { Id: mmUser, Name: 'Alice' }, AccessToken: mmToken });
      return;
    }
    if (url.pathname === `/Users/${mmUser}/Items`) {
      const term = url.searchParams.get('SearchTerm') ?? '';
      const all: { Id: string; Type: string; Name: string; ProductionYear: number; PremiereDate: string; ProviderIds: { Tmdb: string; Imdb?: string } }[] = [
        { Id: mmMovie, Type: 'Movie', Name: 'Blade Runner (NAS Cut)', ProductionYear: 1982, PremiereDate: '1982-06-25T00:00:00Z', ProviderIds: { Tmdb: '78', Imdb: 'tt0083658' } },
      ];
      if (term.toLowerCase().includes('hidden gem')) {
        all.push({ Id: mmHidden, Type: 'Movie', Name: 'Hidden Gem (4K)', ProductionYear: 2025, PremiereDate: '2025-05-01T00:00:00Z', ProviderIds: { Tmdb: '8888' } });
      }
      json(200, { Items: all, TotalRecordCount: all.length });
      return;
    }
    if (url.pathname.startsWith('/Sessions/Playing')) {
      mmPlaybackCalls.push(url.pathname);
      res.writeHead(204).end();
      return;
    }
    if (url.pathname === '/Sessions/Logout') { res.writeHead(204).end(); return; }
    json(404, {});
  }));

  const jfUrl = await listen(t, createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (typeof req.headers['x-emby-authorization'] === 'string') jfAuthHeaders.push(req.headers['x-emby-authorization']);
    await readJson(req);
    const json = (status: number, value: unknown) => res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(value));
    if (url.pathname === '/Users/AuthenticateByName') {
      json(200, { ServerId: 'jf-srv', User: { Id: jfUser, Name: 'Bob' }, AccessToken: jfToken });
      return;
    }
    if (url.pathname === `/Users/${jfUser}/Items`) {
      json(200, {
        Items: [{
          Id: jfMovie, Type: 'Movie', Name: 'Blade Runner (Third-Party)', ProductionYear: 1982,
          PremiereDate: '1982-06-25T00:00:00Z', ProviderIds: { Tmdb: '78' },
        }],
        TotalRecordCount: 1,
      });
      return;
    }
    if (url.pathname === `/Users/${jfUser}/Items/${jfMovie}`) {
      json(200, {
        Id: jfMovie, Type: 'Movie', Name: 'Blade Runner (Third-Party)', ProductionYear: 1982,
        Overview: 'Served from external server.', RunTimeTicks: 70200000000,
        MediaSources: [{ Id: jfMovie, Name: '4K Remux', RunTimeTicks: 70200000000, Container: 'mp4' }],
      });
      return;
    }
    if (url.pathname === `/Items/${jfMovie}/PlaybackInfo`) {
      json(200, {
        PlaySessionId: '9'.repeat(32),
        MediaSources: [{
          Id: jfMovie, Container: 'mp4', SupportsDirectPlay: true,
          MediaStreams: [{ Type: 'Video', Index: 0, Codec: 'h264' }, { Type: 'Audio', Index: 1, Codec: 'aac' }],
        }],
      });
      return;
    }
    if (url.pathname.startsWith('/Sessions/Playing')) {
      jfPlaybackCalls.push(url.pathname);
      res.writeHead(204).end();
      return;
    }
    if (url.pathname === '/Sessions/Logout') { jfLoggedOut = true; res.writeHead(204).end(); return; }
    json(404, {});
  }));

  const tmdbUrl = await listen(t, createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (req.headers.authorization !== 'Bearer meta-secret') { res.writeHead(401).end(); return; }
    if (url.pathname === '/discover/movie') {
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({
        total_pages: 1,
        results: [
          { id: 78, title: 'Blade Runner (Official Metadata)', release_date: '1982-06-25', overview: 'Metadata blurb' },
          { id: 8888, title: 'Hidden Gem', release_date: '2025-05-01', overview: 'Discoverable via on-demand search' },
          { id: 999999, title: 'Far Future Unreleased', release_date: '2099-10-01', overview: 'Future placeholder' },
        ],
      }));
      return;
    }
    res.writeHead(404).end();
  }));

  // Explicitly opt in to the disabled metadata plugin.
  await hub.setPluginEnabled(metadataPlugin.id, true);

  const mmSlot = await hub.connectSlot({
    pluginId: 'source-mediamanager',
    values: { address: mmUrl, username: 'Alice', password: 'pw' },
    deviceId: 'd'.repeat(32),
    serverName: 'Home NAS',
  });
  const jfSlot = await hub.connectSlot({
    pluginId: 'source-jellyfin',
    values: { address: jfUrl, username: 'Bob', password: 'pw' },
    deviceId: 'e'.repeat(32),
    serverName: 'Friends Server',
  });
  const metaSlot = await hub.connectSlot({
    pluginId: metadataPlugin.id,
    values: { apiToken: 'meta-secret', baseUrl: tmdbUrl },
    deviceId: 'f'.repeat(32),
    serverName: 'Metadata Catalog',
  });

  // Plugin-owned third-party switches default strictly to false inside isolated scoped storage.
  assert.equal(await storageBackend.get(`source-jellyfin::${jfSlot.slotId}::externalProxy`), 'false');
  assert.equal(await storageBackend.get(`source-jellyfin::${jfSlot.slotId}::danmuProbe`), 'false');
  assert.ok(jfAuthHeaders.length > 0);
  assert.ok(jfAuthHeaders.every(header => header.includes('Client="Jellyfin Web"') && !/mediamanager/i.test(header)));

  // Default merged sort filters future unreleased items and orders newest release descending.
  const nowMs = Date.parse('2026-12-08T00:00:00Z');
  const first = await hub.browseMerged('movie', '', { nowMs });
  assert.equal(first.warnings.length, 0);
  assert.deepEqual(first.entries.map(e => e.title), ['Hidden Gem', 'Blade Runner (NAS Cut)']);

  // On-demand single search resolves a metadata-only card to a playable server when matching by ProviderIds.
  const hiddenEntry = first.entries[0]!;
  assert.equal(hiddenEntry.metadataOnlyFallback, true);
  const resolvedHidden = await hub.resolvePlayableSources(hiddenEntry);
  assert.equal(resolvedHidden.length, 1);
  assert.equal(resolvedHidden[0]?.slotId, mmSlot.slotId);
  assert.equal(resolvedHidden[0]?.itemId, mmHidden);

  // Move metadata plugin to #1: Level-1 card title changes to metadata plugin, Level-2 playable target stays Home NAS!
  await hub.moveSlot(metaSlot.slotId, -1);
  await hub.moveSlot(metaSlot.slotId, -1);
  const reordered = await hub.browseMerged('movie', '', { nowMs });
  const bladeMetaTop = reordered.entries.find(e => e.providerIds.tmdb === '78')!;
  assert.equal(bladeMetaTop.title, 'Blade Runner (Official Metadata)');
  assert.equal(bladeMetaTop.cardSlotId, metaSlot.slotId);
  assert.equal(bladeMetaTop.targetSlotId, mmSlot.slotId);
  assert.equal(bladeMetaTop.playable, true);

  // Play from the external slot: reporting goes ONLY to that slot, ZERO reports to Home NAS!
  const jfDetail = await hub.details(jfMovie, undefined, jfSlot.slotId);
  assert.equal(jfDetail.slotId, jfSlot.slotId);
  const stream = await hub.prepare(jfMovie, 0, HOST_PLAYBACK_MIME_TYPES, false, { mediaSourceId: jfDetail.versionId, slotId: jfSlot.slotId });
  assert.equal(stream.slotId, jfSlot.slotId);
  await hub.update(stream.id, 'start', 10, false);
  await hub.update(stream.id, 'stop', 45, true);

  assert.deepEqual(jfPlaybackCalls, ['/Sessions/Playing', '/Sessions/Playing/Stopped']);
  assert.deepEqual(mmPlaybackCalls, []);

  // Disconnecting one slot logs it out without affecting remaining slots.
  const remaining = await hub.removeSlot(jfSlot.slotId);
  assert.equal(jfLoggedOut, true);
  assert.equal(remaining.slots.length, 2);
  await hub.signOut();
});

test('library hub seamlessly operates with an arbitrary third-party SourcePlugin without host code changes', async () => {
  const customPlugin: SourcePlugin = {
    manifest: {
      id: 'source-custom-demo',
      name: 'Custom Demo Source',
      version: '1.0.0',
      slot: 'source',
      entry: 'plugin.mjs',
      defaultEnabled: true,
      sourceCapabilities: ['catalog', 'metadata', 'search', 'playback'],
      uiSchema: {
        version: 1,
        sections: [{ id: 'auth', title: 'Auth', fields: [{ id: 'token', kind: 'secret', label: 'Token', required: true }] }],
      },
    },
    async connect(values, context) {
      await context.storage.set('connected', String(values.token ?? ''));
      return {
        serverId: 'custom-1',
        serverName: 'Custom Node',
        playable: true,
        async browseMovies() {
          return {
            entries: [{ id: 'c1', title: 'Custom Film', year: 2025, premiereDate: '2025-01-01', overview: '', duration: 60, position: 0 }],
            next: null,
          };
        },
        async signOut() {},
      };
    },
  };

  const hub = createLibraryHub([customPlugin], '0.1.0');
  const slot = await hub.connectSlot({ pluginId: 'source-custom-demo', values: { token: 'ok' }, deviceId: 'dev-1' });
  assert.equal(slot.pluginId, 'source-custom-demo');
  assert.equal(slot.playable, true);
  const page = await hub.browse('', 0, false, slot.slotId);
  assert.equal(page.entries[0]?.title, 'Custom Film');
  await hub.signOut();
});
