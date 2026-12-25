import assert from 'node:assert/strict';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createMemoryBackend, createScopedStorage, scopedMediaLink, type SourcePlugin, type SourceSession } from '../../packages/plugin-sdk/src/index.ts';
import { buildDiscoveredSourcePlugins } from '../../packages/host-core/src/index.ts';
import { createLibraryHub } from '../../packages/app-state/src/library.ts';
import { retainVideoQuality, separateVideoRenditions } from '../../packages/app-state/src/renditions.ts';
import { portablePlugin } from '../../tools/portable-plugin.mjs';

const path = fileURLToPath(new URL('../../packages/plugins/source-yt-dlp/manifest.json', import.meta.url));
const program = await portablePlugin(path);
const packed = await import('data:text/javascript;base64,' + Buffer.from(program.code).toString('base64'));
const address = 'https://movies.test/films/';
const page = address + 'watch?id=123';
const values = { address, page };

function fixture() {
  const storage = createScopedStorage(createMemoryBackend(), program.manifest.id, 'connection');
  const state = { until: Math.floor(Date.now() / 1000) + 3600, calls: [] as string[], omit: '', reverse: false, id: 'public' };
  const extractMedia = async (target: string) => {
    state.calls.push(target);
    const link = (id: string) => 'https://delivery.test/' + id + '?expire=' + state.until + '&sign=playback-only';
    const formats = [
      { format_id: 'fr', ext: 'm4a', url: link('fr'), language: 'fr', vcodec: 'none', acodec: 'aac', abr: 96 },
      { format_id: 'en', ext: 'webm', url: link('en'), language: 'en', vcodec: 'none', acodec: 'opus', abr: 128 },
      { format_id: 'both', ext: 'mp4', url: link('movie'), vcodec: 'avc1', acodec: 'aac', width: 640, height: 360 },
      ...[480, 1080, 2160].map(height => ({ format_id: String(height), ext: 'mp4', url: link(String(height)),
        vcodec: height > 1080 ? 'hvc1.2.4' : 'avc1.1', acodec: 'none', fps: 24, height, width: Math.round(height * 16 / 9),
        tbr: height * 4, dynamic_range: height > 1080 ? 'HDR10' : 'SDR' })),
    ].filter(row => row.format_id !== state.omit);
    if (state.reverse) formats.reverse();
    return { id: state.id, title: target === page ? 'Cliffs' : 'Harbor', description: 'Live at the coast',
      duration: target === page ? 100 : undefined,
      thumbnail: link('image'), upload_date: '20251230', chapters: [{ start_time: 10, title: 'Rocks' }],
      subtitles: { en: [{ url: link('captions'), ext: 'vtt' }] }, formats };
  };
  return { state, context: { deviceId: 'player', appVersion: '1.0', locale: 'en-US', storage, address, extractMedia } };
}

test('direct address resolution is explicit, scoped, and unavailable to ordinary search', async () => {
  const entries = [{ manifest: program.manifest, loadModule: async () => packed }];
  assert.deepEqual(buildDiscoveredSourcePlugins(entries, { availableHostCapabilities: new Set(['rawHttpHeaders', 'webEngine']) }), []);
  const [discovered] = buildDiscoveredSourcePlugins(entries, { availableHostCapabilities: new Set(['sidecarProcess']) });
  assert.equal(discovered!.manifest.defaultEnabled, false);
  const { state, context } = fixture();
  const plugin: SourcePlugin = { manifest: discovered!.manifest,
    async connect(inputs, info) { return packed.connectSource(inputs, { ...info, extractMedia: context.extractMedia }); } };
  const hub = createLibraryHub([plugin], '1');
  try {
    await hub.setPluginEnabled(plugin.manifest.id, true);
    const { slotId } = await hub.connectSlot({ pluginId: plugin.manifest.id, deviceId: 'desktop', values });
    assert.equal(scopedMediaLink(address, page), page);
    for (const invalid of ['https://movies.test/filmstrip', address + '../private', address + '%2e%2e/private',
      address + 'folder%2fother', 'https://x@movies.test/films/', 'file:///local', page + '#x',
      'http://movies.test/films/', 'https://movies.test:8443/films/', 'text ' + page]) {
      assert.equal(scopedMediaLink(address, invalid), undefined);
      await assert.rejects(hub.resolveMediaLink(slotId, invalid), /forbidden/);
    }
    await assert.rejects(hub.searchCatalog(slotId, 'revision', { text: page, offset: 0, limit: 1 }), /unsupported/);
    assert.deepEqual(state.calls, [page]);
    const second = address + 'next?id=456';
    const result = await hub.resolveMediaLink(slotId, second);
    assert.equal(result.title, 'Harbor');
    assert.match(result.id, /^[0-9a-f]{64}$/);
    const detail = await hub.details(result.id, undefined, slotId);
    assert.equal(detail.chapters[0]?.title, 'Rocks');
    const stream = await hub.prepare(result.id, 0, [], true, { slotId, mediaSourceId: detail.versionId });
    assert.equal(stream.separateVideo?.length, 3);
    assert.equal(detail.duration, 0);
    await hub.update(stream.id, 'start', 0, false, undefined, false, 93.25);
    await hub.update(stream.id, 'progress', 32, false, undefined, false, Infinity);
    await hub.update(stream.id, 'stop', 35, true, undefined, false, -1);
    const restored = await hub.resolveMediaLink(slotId, second);
    assert.equal(restored.position, 35);
    assert.equal(restored.duration, 93.25);
    assert.equal((await hub.details(result.id, undefined, slotId)).duration, 93.25);
    assert.deepEqual(state.calls, [page, second]);
    await hub.removeSlot(slotId);
    await assert.rejects(hub.resolveMediaLink(slotId, page), /unauthorized|forbidden/);
  } finally { await hub.close(); }
});

test('the packed extractor keeps audio continuous, rechecks identities on renewal and restores on-device progress', async () => {
  const { state, context } = fixture();
  const session: SourceSession = await packed.connectSource(values, context);
  const movie = (await session.browseMovies!('', 0)).entries[0]!;
  assert.equal(movie.year, 2025);
  assert.doesNotMatch(JSON.stringify(movie), /movies\.test|delivery\.test|playback-only/);
  const stream = await session.prepare!(movie.id, 0, [], true, { preferredTier: 'high', audioStreamIndex: 1 });
  assert.equal(stream.expiresAtMs, state.until * 1000);
  assert.equal(stream.audioIndex, 1);
  assert.equal(stream.serverAudioSelection, true);
  assert.deepEqual(stream.audioTracks.map(track => track.language), ['en', 'fr']);
  assert.match(stream.url, /\/fr\?/);
  assert.equal(stream.externalSubtitles[0]?.format, 'vtt');
  assert.equal(stream.qualities.find(row => row.id === stream.selectedQualityId)?.height, 1080);
  assert.doesNotMatch(JSON.stringify(stream.qualities), /https|playback-only/);
  const switched: string[] = [];
  const renditions = separateVideoRenditions(stream, async video => { switched.push(new URL(video.url).pathname); },
    new AbortController().signal)!;
  await renditions.select(stream.qualities.find(row => row.height === 480)!.id);
  assert.deepEqual(switched, ['/480']);
  assert.equal(state.calls.length, 1);
  await session.update!(stream.id, 'start', 0, false);
  await session.update!(stream.id, 'progress', 35, false);
  await assert.rejects(session.refreshStream!(stream.id), /request/);
  state.until += 300;
  state.reverse = true;
  state.omit = '480';
  await assert.rejects(session.refreshStream!(stream.id), /request/);
  state.omit = '';
  state.id = 'replacement';
  await assert.rejects(session.refreshStream!(stream.id), /configuration-changed/);
  state.id = 'public';
  const next = await session.refreshStream!(stream.id);
  assert.notEqual(next.url, stream.url);
  assert.match(next.url, /\/fr\?/);
  assert.equal(next.id, stream.id);
  assert.equal(next.selectedQualityId, stream.selectedQualityId);
  assert.equal(retainVideoQuality(next, renditions.selected()).selectedQualityId, renditions.selected());
  assert.equal(next.expiresAtMs, state.until * 1000);
  await session.update!(next.id, 'stop', 38, true);
  await assert.rejects(session.refreshStream!(stream.id), /request/);
  await session.dispose!();
  assert.doesNotMatch((await context.storage.get('catalog'))!, /playback-only|delivery\.test/);
  const restored: SourceSession = await packed.restoreSource(context);
  const resume = await restored.browseMovies!('', 0, true);
  assert.equal(resume.entries[0]!.position, 38);
  const selected = await restored.selectQuality!(stream.qualities.find(row => row.height === 360)!.id,
    38000, { itemId: movie.id, useDecoder: true, options: { mediaSourceId: movie.id }, supported: [] });
  assert.match(selected.url, /\/movie\?/);
  assert.equal(selected.separateVideo, undefined);
  await restored.update!(selected.id, 'start', 38, false);
  await restored.update!(selected.id, 'stop', 100, true, undefined, true);
  assert.deepEqual((await restored.browseMovies!('', 0, true)).entries, []);
  assert.equal((await restored.details!(movie.id)).played, true);
  await restored.signOut();
  assert.deepEqual(await context.storage.listKeys(), []);
  await assert.rejects(packed.restoreSource(context), /unauthorized/);
});

test('only clear complete media or a complete manifest may reach playback', async () => {
  const { context } = fixture();
  const resource = { id: 'a', title: 'A', url: 'https://cdn.test/film.mp4', ext: 'mp4' };
  for (const change of [{ has_drm: true }, { is_live: true }, { entries: [] }, { cookies: 'credential' },
    { http_headers: { Authorization: 'secret' } }, { url: 'file:///local' }, { url: 'http://cdn.test/insecure.mp4' },
    { url: 'https://login@cdn.test/private' }, { url: page }, { url: resource.url + '?expire=1600000000' },
    { protocol: 'http_dash_segments', fragments: [{ path: '/segment' }] }, { acodec: 'none' }]) {
    await assert.rejects(packed.connectSource(values, { ...context, extractMedia: async () => ({ ...resource, ...change }) }),
      /address|forbidden|unsupported/);
  }
  for (const [protocol, ext] of [['m3u8_native', 'm3u8'], ['http_dash_segments', 'mpd']] as const) {
    const master = 'https://cdn.test/master.' + ext;
    const session: SourceSession = await packed.connectSource(values, { ...context,
      extractMedia: async () => ({ ...resource, formats: [{ protocol, url: resource.url, manifest_url: master }] }) });
    const movie = (await session.browseMovies!('', 0)).entries[0]!;
    const stream = await session.prepare!(movie.id, 0, [], true);
    assert.equal(stream.url, master);
    assert.equal(stream.extension, ext);
    assert.equal(stream.isHls, ext === 'm3u8');
    assert.equal(stream.separateVideo, undefined);
    await session.signOut();
  }
});
