import assert from 'node:assert/strict';
import test from 'node:test';
import {
  accessibleMediaSlots, canReportPlaybackToSlot, canSyncCrossSourceStateToSlot, createConnectionSlot, isPersonalMediaSlot,
  mergeCatalogEntries, resolveCardPresentation, resolveDetailTarget, resolveStreamDeliveryRoute, sortByLatestRelease,
} from '../../packages/host-core/src/index.ts';

test('only profiles with verified access can expose downloads when a PIN provider fails to restore', () => {
  const plain = createConnectionSlot({
    slotId: 'offline', pluginId: 'archive', serverId: 's1', serverName: 'Server', userId: 'u1', deviceId: 'tablet',
    capabilities: ['playback', 'offlineDownload'],
  });
  const protectedSlot = createConnectionSlot({
    ...plain, slotId: 'pin', userId: 'u2', capabilities: [...plain.capabilities, 'profileLock'],
  });
  const slots = [plain, protectedSlot,
    createConnectionSlot({ ...plain, slotId: 'stream', capabilities: ['playback'] }),
    createConnectionSlot({ ...plain, slotId: 'guest', userId: undefined }),
    createConnectionSlot({ ...plain, slotId: 'disabled', enabled: false }),
    createConnectionSlot({ ...plain, slotId: 'admin', accountKind: 'admin-api-key' }),
    createConnectionSlot({ ...plain, slotId: 'metadata', playable: false })];
  const scope = { slots, unavailable: ['offline', 'pin'] };
  assert.deepEqual(accessibleMediaSlots(scope).map(slot => slot.slotId), ['stream', 'guest']);
  assert.deepEqual(accessibleMediaSlots(scope, 'downloads'), [plain]);
  const restored = { slots, unavailable: [] };
  assert.deepEqual(accessibleMediaSlots({ ...restored, locked: ['pin'] }, 'downloads'), [plain]);
  assert.deepEqual(accessibleMediaSlots({ ...restored, locked: ['pin'] }).map(slot => slot.slotId), ['offline', 'stream', 'guest']);
  assert.deepEqual(accessibleMediaSlots(restored, 'downloads'), [plain, protectedSlot]);
});

test('enforces capability-driven cross-source sync, single-stream reporting, and admin API-key isolation', () => {
  const syncHubSlot = createConnectionSlot({
    slotId: 'hub-1', pluginId: 'source-plugin-hub',
    serverId: 'srv-hub', serverName: 'Self-Hosted Hub', userId: '1'.repeat(32), deviceId: 'd1',
    capabilities: ['catalog', 'metadata', 'search', 'playback', 'userState', 'crossSourceSyncHub'],
  });
  const thirdPartyA = createConnectionSlot({
    slotId: 'ext-a', pluginId: 'source-plugin-a',
    serverId: 'srv-a', serverName: 'External A', userId: '2'.repeat(32), deviceId: 'd2',
    capabilities: ['catalog', 'metadata', 'search', 'playback', 'userState'],
  });
  const thirdPartyB = createConnectionSlot({
    slotId: 'ext-b', pluginId: 'source-plugin-b',
    serverId: 'srv-b', serverName: 'External B', userId: '3'.repeat(32), deviceId: 'd3',
    capabilities: ['catalog', 'metadata', 'search', 'playback', 'userState'],
  });
  const metadataOnly = createConnectionSlot({
    slotId: 'meta-1', pluginId: 'source-metadata-a',
    serverId: 'meta-a', serverName: 'Metadata Catalog', deviceId: 'd-meta',
    capabilities: ['catalog', 'metadata', 'search'],
  });
  const adminKey = createConnectionSlot({
    slotId: 'hub-admin', pluginId: 'source-plugin-hub',
    serverId: 'srv-hub', serverName: 'Hub Admin', accountKind: 'admin-api-key', userId: 'opaque', deviceId: 'd4',
    capabilities: ['catalog', 'playback', 'declarativeAdmin', 'crossSourceSyncHub'],
  });

  // Playable status derives purely from declared capabilities (and is revoked for admin API-key slots).
  assert.equal(syncHubSlot.playable, true);
  assert.equal(thirdPartyA.playable, true);
  assert.equal(metadataOnly.playable, false);

  // Administrative credentials stay restricted even when the source also supports personal accounts.
  assert.deepEqual(adminKey.capabilities, ['declarativeAdmin']);
  assert.equal(createConnectionSlot({ ...thirdPartyA, userId: '0'.repeat(32), accountKind: 'user' }).playable, true);
  assert.equal(createConnectionSlot({ ...thirdPartyA, accountKind: 'admin-api-key' }).playable, false);
  assert.equal(adminKey.isApiKeyAdmin, true);
  assert.equal(adminKey.playable, false);
  assert.equal(isPersonalMediaSlot(adminKey), false);
  assert.equal(isPersonalMediaSlot(metadataOnly), false);
  assert.equal(isPersonalMediaSlot(thirdPartyA), true);

  // Playback events ONLY go to the single slot serving the active stream.
  assert.equal(canReportPlaybackToSlot('ext-a', thirdPartyA), true);
  assert.equal(canReportPlaybackToSlot('ext-a', thirdPartyB), false);
  assert.equal(canReportPlaybackToSlot('ext-a', syncHubSlot), false);

  // Cross-source state sync is ONLY allowed toward slots declaring crossSourceSyncHub.
  assert.equal(canSyncCrossSourceStateToSlot('ext-a', syncHubSlot), true);
  assert.equal(canSyncCrossSourceStateToSlot('hub-1', thirdPartyA), false);
  assert.equal(canSyncCrossSourceStateToSlot('ext-a', thirdPartyB), false);
  assert.equal(canSyncCrossSourceStateToSlot('ext-a', adminKey), false);
  for (const denied of [
    createConnectionSlot({ ...syncHubSlot, accountKind: 'anonymous' }),
    createConnectionSlot({ ...syncHubSlot, playable: false }),
    createConnectionSlot({ ...syncHubSlot, userId: undefined }),
  ]) {
    assert.ok(!denied.capabilities.includes('crossSourceSyncHub'));
    assert.equal(canSyncCrossSourceStateToSlot('ext-a', denied), false);
  }
  assert.equal(canSyncCrossSourceStateToSlot('ext-a', { ...syncHubSlot, playable: false }), false);
  assert.equal(canSyncCrossSourceStateToSlot('ext-a', { ...syncHubSlot, userId: undefined }), false);
});

test('merges ProviderIds conservatively within the same domain without transitive conflicts', () => {
  const merged = mergeCatalogEntries([
    { slotId: 's1', itemId: 'm1', domain: 'movie', playable: true, title: 'Film A', providerIds: { tmdb: '100', imdb: 'TT0001' } },
    { slotId: 's2', itemId: 'm2', domain: 'movie', playable: true, title: 'Film A (TMDB only)', providerIds: { tmdb: '100' } },
    // Conflicting IMDb ID must NEVER merge transitively via s2!
    { slotId: 's3', itemId: 'm3', domain: 'movie', playable: true, title: 'Wrong Film', providerIds: { tmdb: '100', imdb: 'tt9999' } },
    // Different domain (series with same TMDB numeric ID) must NEVER merge with movie!
    { slotId: 's1', itemId: 'tv1', domain: 'series', playable: true, title: 'Series 100', providerIds: { tmdb: '100' } },
  ]);

  assert.equal(merged.totalCountKnown, false);
  assert.equal(merged.groups.length, 3);
  assert.deepEqual(merged.groups[0]?.sources.map(s => s.itemId), ['m1', 'm2']);
  assert.deepEqual(merged.groups[1]?.sources.map(s => s.itemId), ['m3']);
  assert.deepEqual(merged.groups[2]?.sources.map(s => s.itemId), ['tv1']);
});

test('a later bridge unites both compatible catalogs without absorbing a conflicting edition', () => {
  const work = { domain: 'movie', title: 'Reef', playable: true } as const;
  const inputs = [
    { ...work, slotId: 'one', itemId: 'a', providerIds: { tmdb: '1', tvdb: '20', anilist: '3' } },
    { ...work, slotId: 'two', itemId: 'b', providerIds: { imdb: 'tt1', musicbrainz: 'b' } },
    { ...work, slotId: 'three', itemId: 'c', providerIds: { tmdb: '1', imdb: 'TT1' } },
    { ...work, slotId: 'four', itemId: 'd', providerIds: { tmdb: '1', tvdb: '99' } },
  ];
  function* permutations<T>(values: T[]): Generator<T[]> {
    if (!values.length) yield [];
    for (const [i, first] of values.entries()) {
      for (const rest of permutations(values.filter((_, n) => n !== i))) yield [first, ...rest];
    }
  }
  const keys = new Set<string>();
  for (const ordered of permutations(inputs)) {
    const { groups } = mergeCatalogEntries(ordered);
    assert.equal(groups.length, 2);
    assert.equal(groups[0]?.sources[0]?.itemId, ordered[0]?.itemId);
    const unified = groups.find(group => group.providerIds.tvdb === '20')!;
    assert.deepEqual(unified.sources.map(entry => entry.itemId),
      ordered.filter(entry => entry.itemId !== 'd').map(entry => entry.itemId));
    assert.deepEqual(unified.providerIds, { tmdb: '1', tvdb: '20', anilist: '3', imdb: 'tt1', musicbrainz: 'b' });
    keys.add(unified.key);
  }
  assert.equal(keys.size, 1);
});

test('slot, item and provider identifiers cannot supply delimiters for another card', () => {
  const work = { domain: 'movie', title: 'Reef', playable: true } as const;
  const items = [
    { ...work, slotId: 's:one', itemId: 'two' },
    { ...work, slotId: 's', itemId: 'one:two' },
    { ...work, slotId: 's%3aone', itemId: 'two' },
    { ...work, slotId: 's\0one', itemId: 'two' },
    { ...work, slotId: 's', itemId: 'one\0two' },
    { ...work, slotId: 's', itemId: 'three', providerIds: { tmdb: '1,imdb=tt2' } },
    { ...work, slotId: 's', itemId: 'four', providerIds: { tmdb: '1', imdb: 'tt2' } },
    { ...work, slotId: 'tmdb=1', itemId: 'movie' },
    { ...work, slotId: 's', itemId: 'movie', providerIds: { tmdb: '1:movie' } },
  ];
  const { groups } = mergeCatalogEntries([...items, ...items]);
  assert.equal(groups.length, items.length);
  assert.equal(new Set(groups.map(group => group.key)).size, items.length);
  assert.ok(groups.every(group => group.sources.length === 1));
});

test('applies two-level source priority: card layer honors TMDB rank while detail layer binds playable server', () => {
  const { groups } = mergeCatalogEntries([
    { slotId: 'curated-mm', itemId: 'a', domain: 'series', playable: true, title: 'Curated Title', providerIds: { tmdb: '55' } },
    { slotId: 'tmdb', itemId: '55', domain: 'series', playable: false, title: 'TMDB Title', providerIds: { tmdb: '55' } },
    { slotId: 'rough-jf', itemId: 'b', domain: 'series', playable: true, title: 'Rough Scrape Title', providerIds: { tmdb: '55' } },
  ]);
  const group = groups[0]!;

  // Priority: curated-mm > tmdb > rough-jf -> curated server overrides TMDB on card too.
  assert.equal(resolveCardPresentation(group, ['curated-mm', 'tmdb', 'rough-jf']).slotId, 'curated-mm');

  // Priority: tmdb > rough-jf > curated-mm -> TMDB overrides card, but detail MUST bind highest playable server (rough-jf).
  assert.equal(resolveCardPresentation(group, ['tmdb', 'rough-jf', 'curated-mm']).slotId, 'tmdb');
  const detail = resolveDetailTarget(group, ['tmdb', 'rough-jf', 'curated-mm']);
  assert.equal(detail.metadataOnlyFallback, false);
  assert.equal(detail.target.slotId, 'rough-jf');
  assert.deepEqual(detail.playableAlternatives.map(s => s.slotId), ['rough-jf', 'curated-mm']);

  // Switching edition/server switches detail target to the chosen playable server.
  const switched = resolveDetailTarget(group, ['tmdb', 'rough-jf', 'curated-mm'], 'curated-mm');
  assert.equal(switched.target.slotId, 'curated-mm');

  // Metadata-only fallback when no playable server owns the title.
  const tmdbOnly = mergeCatalogEntries([
    { slotId: 'tmdb', itemId: '999', domain: 'movie', playable: false, title: 'Unowned Film', providerIds: { tmdb: '999' } },
  ]).groups[0]!;
  const fallback = resolveDetailTarget(tmdbOnly, ['curated-mm', 'tmdb']);
  assert.equal(fallback.metadataOnlyFallback, true);
  assert.equal(fallback.target.slotId, 'tmdb');
});

test('sorts movies and series by latest release or aired episode date descending and filters unreleased', () => {
  const now = Date.parse('2026-12-08T00:00:00Z');
  const sorted = sortByLatestRelease([
    { domain: 'movie' as const, title: 'Future Film', premiereDate: '2027-05-01' },
    { domain: 'movie' as const, title: 'Episode 2', premiereDate: '2026-06-01' },
    { domain: 'movie' as const, title: 'Episode 10', premiereDate: '2026-06-01' },
    { domain: 'series' as const, title: 'Ongoing Show', premiereDate: '2020-01-01', latestEpisodeAiredAt: '2026-12-01' },
    { domain: 'movie' as const, title: 'Classic', year: 1999 },
  ], { nowMs: now, excludeUnreleased: true });

  assert.deepEqual(sorted.map(i => i.title), ['Ongoing Show', 'Episode 2', 'Episode 10', 'Classic']);
});

test('resolves four-tier VFS delivery by longest path prefix with static-credential and CORS safeguards', () => {
  const rules = [
    { pathPrefix: '/media', mode: 'server' as const },
    { pathPrefix: '/media/cloud', mode: 'redirect-302' as const, proxyConfigured: true },
    { pathPrefix: '/media/cloud/locked', mode: 'proxy-via-server' as const, proxyConfigured: true },
  ];

  // Longest prefix matches /media/cloud/locked over /media/cloud.
  assert.deepEqual(resolveStreamDeliveryRoute({
    virtualPath: '/media/cloud/locked/film.mkv', rules, requireCors: true,
  }), { mode: 'proxy-via-server', matchedPrefix: '/media/cloud/locked' });

  // Direct 302 succeeds when short-lived URL has no embedded credentials and supports CORS.
  assert.deepEqual(resolveStreamDeliveryRoute({
    virtualPath: '/media/cloud/open.mp4', rules, upstreamUrl: 'https://cdn.example/signed?exp=999',
    requireCors: true, corsSupported: true,
  }), { mode: 'redirect-302', matchedPrefix: '/media/cloud' });

  // NEVER expose static credentials in a 302 redirect; downgrade to redirect-proxy (or server if no proxy).
  assert.deepEqual(resolveStreamDeliveryRoute({
    virtualPath: '/media/cloud/dav.mkv', rules, upstreamUrl: 'https://user:pass@dav.example/dav.mkv',
    requireCors: false,
  }), { mode: 'redirect-proxy', matchedPrefix: '/media/cloud', downgradedReason: 'static-credentials' });

  // Browser lacking CORS on 302 target downgrades cleanly to redirect-proxy or server.
  assert.deepEqual(resolveStreamDeliveryRoute({
    virtualPath: '/media/cloud/nocors.mp4', rules: [{ pathPrefix: '/media/cloud', mode: 'redirect-302' }],
    requireCors: true, corsSupported: false, proxyConfigured: false,
  }), { mode: 'server', matchedPrefix: '/media/cloud', downgradedReason: 'missing-cors' });
});
