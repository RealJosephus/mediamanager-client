import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createMemoryBackend, createScopedStorage, type SourceFetch, type SourceSession } from '../../packages/plugin-sdk/src/index.ts';
import { providerAccess } from '../../packages/host-core/src/source-runtime.ts';
import { buildDiscoveredSourcePlugins } from '../../packages/host-core/src/index.ts';
import { portablePlugin } from '../../tools/portable-plugin.mjs';
import { queryKey, signedQuery } from '../../packages/plugins/source-bilibili-api/query.mjs';
import { bilibiliEndpoints, bvid, images, key } from './bilibili-endpoints.ts';

const path = fileURLToPath(new URL('../../packages/plugins/source-bilibili-api/manifest.json', import.meta.url));
const program = await portablePlugin(path);
const packed = await import('data:text/javascript;base64,' + Buffer.from(program.code).toString('base64'));
test('only the TV remote host discovers the native source, even with native HTTP elsewhere', () => {
  const entries = [{ manifest: program.manifest, loadModule: async () => packed }];
  assert.deepEqual(buildDiscoveredSourcePlugins(entries, {
    availableHostCapabilities: new Set(['rawHttpHeaders', 'webEngine', 'sidecarProcess']),
  }), []);
  const tv = buildDiscoveredSourcePlugins(entries, { availableHostCapabilities: new Set(['rawHttpHeaders', 'tvRemote']) });
  assert.deepEqual(tv.map(plugin => plugin.manifest.id), [program.manifest.id]);
});

test('WBI uses sorted UTF-8 percent encoding and the current navigation keys', () => {
  const mixin = queryKey(images);
  assert.equal(mixin, 'ea1db124af3c7062474693fa704f4ff8');
  const raw = 'bar=514&foo=114&keyword=%E6%B5%B7%20%26%20sea&wts=1702204169&zab=1919810';
  assert.equal(signedQuery(mixin, { foo: 114, bar: 514, zab: 1919810, keyword: "\u6d77 & sea!'()*" }, 1702204169000),
    raw + '&w_rid=' + createHash('md5').update(raw + mixin).digest('hex'));
});

function fixture() {
  const storage = createScopedStorage(createMemoryBackend(), program.manifest.id, 'connection');
  const scope = providerAccess(program.manifest, {});
  const { state, respond } = bilibiliEndpoints();
  const fetch: SourceFetch = async (input, init = {}) => {
    const url = new URL(String(input)), cookies = init.sessionCookies;
    assert.equal(init.redirect, 'error');
    const headers = new Headers(init.headers);
    assert.ok(scope.authorize(url, headers, false, cookies));
    assert.equal(headers.has('cookie'), false);
    return respond(url, cookies);
  };
  return { state, context: { deviceId: 'player', appVersion: '1.0', locale: 'en-US', storage, fetch } };
}

test('standalone source pairs, restores, browses and renews independent split playback sessions', async () => {
  const { state, context } = fixture();
  const pair = await packed.beginDeviceSignIn({ codec: 'hevc' }, context);
  assert.equal(new URL(pair.qrUrl).searchParams.get('qrcode_key'), key);
  const poll = () => pair.poll(new AbortController().signal);
  assert.equal(await poll(), undefined);
  assert.equal(await poll(), undefined);
  assert.equal(await context.storage.get('session'), null);
  const first: SourceSession = await poll();
  await assert.rejects(poll(), /expired/);
  assert.equal(first.userId, '42');
  assert.equal(first.username, 'Viewer');
  assert.equal(JSON.stringify(first).includes('private'), false);
  await first.dispose!();
  const user: SourceSession = await packed.restoreSource(context);
  const model = await user.presentation!({ television: true });
  assert.deepEqual(model.search?.groups, ['videos']);
  const search = await user.searchCatalog!(model.revision, { text: 'A & B', offset: 0, limit: 20 });
  assert.equal(search.entries[0]?.kind, 'video');
  assert.equal(search.entries[0]?.id, bvid);
  assert.equal(search.next, 20);
  await assert.rejects(user.fetchPage!('expired', 'popular', 0), /configuration-changed/);
  const popular = await user.browseMovies!('', 20);
  assert.equal(popular.next, null);
  assert.equal(popular.entries[0]!.duration, 180);
  assert.equal(popular.entries[0]!.title, 'A & B');
  assert.equal((await user.browseMovies!('A & B', 0)).next, 20);
  assert.equal((await user.browseMovies!('https://www.bilibili.com/video/av123/', 0)).entries[0]!.id, bvid);
  const movie = await user.details!(bvid, '2');
  assert.equal(movie.duration, 80);
  assert.equal(movie.versions.length, 2);
  const options = { mediaSourceId: '2' };
  const stream = await user.prepare!(bvid, 0, [], true, options);
  assert.match(stream.url, /audio\.m4s/);
  assert.equal(stream.separateVideo?.length, 3);
  assert.equal(stream.selectedQualityId, 'dash:80:hevc');
  assert.equal(stream.expiresAtMs, state.deadline * 1000);
  assert.equal(JSON.stringify(stream).includes('private'), false);
  await user.update!(stream.id, 'progress', 35, false);
  assert.equal((await user.browseMovies!('', 0, true)).entries[0]!.position, 35);
  const resumed = await user.details!(bvid);
  assert.equal(resumed.position, 35);
  assert.equal(resumed.versionId, '2');
  await assert.rejects(user.refreshStream!(stream.id), /request/);
  state.deadline += 900;
  const refreshed = await user.refreshStream!(stream.id);
  assert.equal(refreshed.id, stream.id);
  assert.notEqual(refreshed.url, stream.url);
  assert.equal(refreshed.selectedQualityId, stream.selectedQualityId);
  await user.update!(stream.id, 'stop', 35, true);
  await assert.rejects(user.refreshStream!(stream.id), /request/);
  const changed = await user.selectQuality!('dash:64:h264', 35000, { itemId: bvid, options, supported: [], useDecoder: true });
  assert.notEqual(changed.id, stream.id);
  assert.equal(changed.selectedQualityId, 'dash:64:h264');
  assert.ok(state.signed >= 5);
  await user.update!(changed.id, 'stop', 80, true);
  assert.equal((await user.browseMovies!('', 0, true)).entries.length, 0);
  const low = await user.prepare!(bvid, 0, [], true, { ...options, preferredTier: 'low' });
  assert.equal(low.selectedQualityId, 'dash:64:h264');
  await user.update!(low.id, 'stop', 0, true);
  await assert.rejects(user.selectQuality!('auto', 0, { itemId: bvid, options, supported: [], useDecoder: true }), /unsupported/);
  await user.signOut();
  await assert.rejects(packed.restoreSource(context), /unauthorized/);
});

test('TV popular, keyword and direct video reads abort independently of the signed-in source', async () => {
  const { context } = fixture();
  const account = new AbortController();
  const transport = context.fetch;
  let hold: ReturnType<typeof Promise.withResolvers<AbortSignal>> | undefined;
  context.fetch = async (input, init) => {
    if (!hold) return transport(input, init);
    const signal = init?.signal;
    assert.ok(signal);
    hold.resolve(signal);
    return new Promise<never>((_, reject) => signal.addEventListener('abort', () => reject(Error('cancelled'))));
  };
  const session: SourceSession = await packed.connectSource({}, { ...context, signal: account.signal });
  const model = await session.presentation!({ television: true });
  const excluded = await session.searchCatalog!(model.revision, { text: 'A & B', offset: 0, limit: 20, excludeGroups: ['videos'] });
  assert.deepEqual(excluded.entries, []);
  for (const text of ['A & B', bvid, '']) {
    hold = Promise.withResolvers<AbortSignal>();
    const owner = new AbortController();
    const pending = assert.rejects(text
      ? session.searchCatalog!(model.revision, { text, offset: 0, limit: 20 }, owner.signal)
      : session.browseMovies!('', 20, false, 'zh-CN', undefined, owner.signal), /cancelled/);
    const signal = await hold.promise;
    owner.abort();
    await pending;
    assert.equal(signal.aborted, true);
    assert.equal(account.signal.aborted, false);
    hold = undefined;
    assert.equal((await session.browseMovies!(text, text ? 0 : 20, false, 'zh-CN')).entries[0]?.id, bvid);
  }
  await session.dispose!();
});

test('native constraints, session identity, protected media and unexpected hosts fail closed', async () => {
  const { state, context } = fixture();
  const guest: SourceSession = await packed.connectSource({}, context);
  assert.equal(guest.accountKind, 'anonymous');
  const limits = { maxWidth: 1280, maxHeight: 720, maxFrameRate: 30, videoCodecs: ['h264'], maxBitDepth: 8 };
  const start = () => guest.prepare!(bvid, 0, [], true, { mediaSourceId: '2', videoLimits: limits });
  assert.deepEqual((await start()).qualities.map(q => q.id), ['dash:64:h264']);
  state.host = 'bilivideo.com.invalid';
  await assert.rejects(start(), /unsupported/);
  state.drm = true;
  await assert.rejects(start(), /forbidden/);
  await guest.signOut();
  for (const scenario of ['wrongAccount', 'foreignCallback', 'expired', 'cancelled']) {
    const { state, context } = fixture();
    state.codes = [scenario === 'expired' ? 86038 : 0];
    if (scenario === 'wrongAccount') state.wrongAccount = true;
    if (scenario === 'foreignCallback') state.redirect = 'https://unrelated.invalid';
    const challenge = await packed.beginDeviceSignIn({}, context);
    if (scenario === 'cancelled') challenge.dispose();
    await assert.rejects(challenge.poll(new AbortController().signal), /unauthorized|response|expired/);
    assert.equal(await context.storage.get('session'), null);
  }
});
