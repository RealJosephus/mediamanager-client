import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createMemoryBackend, createScopedStorage, type SourceFetch, type SourceSession } from '../../packages/plugin-sdk/src/index.ts';
import { providerAccess } from '../../packages/host-core/src/source-runtime.ts';
import { buildDiscoveredSourcePlugins } from '../../packages/host-core/src/index.ts';
import { portablePlugin } from '../../tools/portable-plugin.mjs';
import { queryKey, signedQuery } from '../../packages/plugins/source-bilibili-api/query.mjs';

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
const key = '0123456789abcdef'.repeat(2);
const images = {
  img_url: 'https://i0.hdslb.com/bfs/wbi/7cd084941338484aae1ad9425b84077c.png',
  sub_url: 'https://i0.hdslb.com/bfs/wbi/4932caff0ff746eab6f01bf08b70ac45.png',
};

test('WBI uses sorted UTF-8 percent encoding and the current navigation keys', () => {
  const mixin = queryKey(images);
  assert.equal(mixin, 'ea1db124af3c7062474693fa704f4ff8');
  const raw = 'bar=514&foo=114&keyword=%E6%B5%B7%20%26%20sea&wts=1702204169&zab=1919810';
  assert.equal(signedQuery(mixin, { foo: 114, bar: 514, zab: 1919810, keyword: "\u6d77 & sea!'()*" }, 1702204169000),
    raw + '&w_rid=' + createHash('md5').update(raw + mixin).digest('hex'));
});

const bvid = 'BV1abcd12345';
const video = { bvid, aid: 123, title: '<em class="keyword">A</em> &amp; B', duration: '3:00', pic: '//i0.hdslb.com/poster.jpg',
  owner: { name: 'Author' }, pages: [{ cid: 1, duration: 100, part: 'One' }, { cid: 2, duration: 80, part: 'Two' }] };

function fixture() {
  const storage = createScopedStorage(createMemoryBackend(), program.manifest.id, 'connection');
  const scope = providerAccess(program.manifest, {});
  const state = { signed: 0, paired: false, wrongAccount: false, drm: false, redirect: 'https://passport.biligame.com',
    codes: [86101, 86090, 0], deadline: Math.floor(Date.now() / 1000) + 3600, host: 'cdn.bilivideo.com' };
  const fetch: SourceFetch = async (input, init = {}) => {
    const url = new URL(String(input)), cookies = init.sessionCookies;
    assert.equal(init.redirect, 'error');
    const headers = new Headers(init.headers);
    assert.ok(scope.authorize(url, headers, false, cookies));
    assert.equal(headers.has('cookie'), false);
    assert.ok(!url.href.includes('private'));
    const ok = (data: unknown, code = 0) => Response.json({ code, data });
    if (url.hostname === 'passport.bilibili.com') {
      assert.equal(cookies, undefined);
      if (url.pathname.endsWith('/generate')) return ok({ qrcode_key: key,
        url: url.origin + '/h5-app/passport/login/scan?navhide=1&qrcode_key=' + key });
      assert.equal(url.pathname, '/x/passport-login/web/qrcode/poll');
      assert.equal(url.searchParams.get('qrcode_key'), key);
      const code = state.codes.shift();
      if (code !== 0) return ok({ code });
      state.paired = true;
      return ok({ code, url: state.redirect + '/crossDomain?DedeUserID=42&DedeUserID__ckMd5=hash&SESSDATA=private%2Ctest&bili_jct=csrf' });
    }
    assert.equal(url.hostname, 'api.bilibili.com');
    if (url.pathname === '/x/frontend/finger/spi') return ok({ b_3: 'device3', b_4: 'device4' });
    assert.equal(cookies?.buvid3, 'device3');
    assert.equal(cookies?.SESSDATA, state.paired ? 'private%2Ctest' : undefined);
    if (url.pathname === '/x/web-interface/nav') return ok({ wbi_img: images, mid: state.wrongAccount ? 23 : 42,
      uname: state.paired ? 'Viewer' : '', isLogin: state.paired }, state.paired ? 0 : -101);
    if (url.pathname === '/x/web-interface/popular') {
      assert.equal(url.searchParams.get('pn'), '2');
      return ok({ list: [video], no_more: true });
    }
    if (url.pathname === '/x/web-interface/view') {
      assert.ok(url.searchParams.get('bvid') === bvid || url.searchParams.get('aid') === '123');
      return ok(video);
    }
    const [query, signature] = url.search.slice(1).split('&w_rid=');
    assert.equal(signature, createHash('md5').update(query + queryKey(images)).digest('hex'));
    state.signed++;
    if (url.pathname === '/x/web-interface/wbi/search/type') {
      assert.equal(url.searchParams.get('keyword'), 'A & B');
      return ok({ result: [video], numPages: 12 });
    }
    assert.equal(url.pathname, '/x/player/wbi/playurl');
    assert.equal(url.searchParams.get('cid'), '2');
    assert.equal(url.searchParams.get('bvid'), bvid);
    const media = (name: string, offset = 0) => 'https://' + state.host + '/' + name + '.m4s?deadline=' + (state.deadline + offset);
    return ok({ is_drm: state.drm, dash: {
      audio: [{ id: 30280, baseUrl: media('audio', 20), bandwidth: 192000, codecs: 'mp4a.40.2' }],
      video: [{ id: 80, base_url: media('avc'), bandwidth: 4000000, codecid: 7, width: 1920, height: 1080, frame_rate: '30000/1001' },
        { id: 80, baseUrl: media('hevc'), bandwidth: 2000000, codecid: 12, width: 1920, height: 1080, frameRate: '30000/1001' },
        { id: 64, baseUrl: media('small'), bandwidth: 1200000, codecid: 7, width: 1280, height: 720, frameRate: '30' }],
    } });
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
  await user.signOut();
  await assert.rejects(packed.restoreSource(context), /unauthorized/);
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
