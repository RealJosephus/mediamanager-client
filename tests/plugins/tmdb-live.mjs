import assert from 'node:assert/strict';
import test from 'node:test';
import { connectSource, restoreSource } from '../../packages/plugins/source-tmdb/catalog.mjs';

test('the installed TMDB credential serves real discovery, search and details across a restored session', { timeout: 100000 }, async t => {
  const entries = new Map(), requests = [];
  const context = {
    deviceId: 'tmdb-validation', appVersion: '1.0', locale: 'en-US',
    storage: { async get(key) { return entries.get(key) ?? null; }, async set(key, value) { entries.set(key, value); } },
  };
  const transport = globalThis.fetch;
  t.after(() => { globalThis.fetch = transport; });
  globalThis.fetch = async (input, options) => {
    const url = new URL(input);
    assert.equal(url.origin, 'https://api.themoviedb.org');
    assert.equal(options.redirect, 'error');
    assert.ok(url.searchParams.has('api_key'));
    const response = await transport(input, options);
    requests.push(url.pathname);
    t.diagnostic(`${url.pathname} HTTP ${response.status} ${response.headers.get('content-type')?.split(';')[0]}`);
    return response;
  };
  const source = await connectSource({}, context);
  assert.equal(source.playable, false);
  const page = await source.browseMovies('');
  assert.ok(page.entries.length > 0);
  assert.equal(requests.length, 1);
  assert.equal(JSON.parse(entries.get('settings')).apiToken, '');
  await source.signOut();
  const restored = await restoreSource(context);
  assert.ok((await restored.browseMovies('')).entries.length > 0);
  assert.equal(requests.length, 2);
  for (const [domain, title, query] of [['movie', 'Blade Runner', 'browseMovies'], ['series', 'Breaking Bad', 'browseSeries']]) {
    const [item] = (await restored[query](title)).entries;
    assert.ok(item?.title && item.providerIds.tmdb);
    const detail = await restored.catalogDetails(domain, item.id);
    assert.equal(detail.providerIds.tmdb, item.providerIds.tmdb);
    assert.ok(detail.overview && detail.title);
    assert.ok(detail.providerIds.imdb || detail.providerIds.tvdb);
  }
  assert.equal(requests.length, 6);
  const cached = [...entries].filter(([key]) => key !== 'settings');
  assert.ok(cached.length > 0);
  for (const [key, value] of cached) {
    assert.match(key, /^catalog\.v1\.\d+$/);
    assert.doesNotMatch(JSON.parse(value).key, /Blade Runner|Breaking Bad|api_key|Authorization/i);
  }
  await restored.signOut();
});
