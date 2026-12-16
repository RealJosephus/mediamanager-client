import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { createPluginRuntimeRegistry } from '../../packages/host-core/src/index.ts';
import { createMemoryBackend, createScopedStorage, pluginInputValues, restoreSchemaValues, validateUiSchema, type DanmakuFingerprint, type SourceFetch } from '../../packages/plugin-sdk/src/index.ts';
import manifest from '../../packages/plugins/danmaku-dandanplay/manifest.json' with { type: 'json' };
import * as plugin from '../../packages/plugins/danmaku-dandanplay/comments.mjs';
import { connectSource, restoreSource } from '../../packages/plugins/source-jellyfin/catalog.mjs';
import { mediaFingerprint, prefixBytes } from '../../apps/web/src/danmaku-fingerprint.ts';
import { automaticCommentMatch } from '../../packages/app-state/src/danmaku.ts';

function context(transport: SourceFetch) {
  return { deviceId: 'test-player', appVersion: '1.0', locale: 'en-US', fetch: transport,
    storage: createScopedStorage(createMemoryBackend(), manifest.id, 'test-slot') };
}
const fp: DanmakuFingerprint = { title: 'Moon & Stars', episodeNumber: 3, fileName: 'a/b/Moon.S02E03.mkv',
  durationSeconds: 1800.25, prefixMd5: '0123456789abcdef0123456789abcdef', fileSizeBytes: 12345 };

test('registry loads the optional XML reader only on enable, normalizes cues and applies filters without I/O', async () => {
  let loads = 0;
  const runtime = createPluginRuntimeRegistry([{ manifest, async loadModule() { loads++; return plugin; } }]);
  const xml = '<?xml version="1.0"?><i><chatid>123</chatid><!-- <d p="0,1">fake</d> -->'
    + '<d p="8,4,25,255,0,0,uid,1"><![CDATA[<Hello & goodbye>]]></d>'
    + '<d p=\'1.25,5,25,16711680,0,0,[AcFun]7,2,2\'>A &amp; B &#x1F600; (likes:12)</d>'
    + '<d p="3,1,25,65280,0,0,user,3">Hi 👍 4</d><d p="bad,1,25,0">bad time</d>'
    + '<d p="0,8,25,0">unsupported mode</d><d p="2,1,25,0"></d></i>';
  assert.equal(runtime.listPlugins('danmaku')[0]?.enabled, false);
  const fingerprint = { title: 'Moon', sidecarXmlText: xml };
  await assert.rejects(runtime.fetchDanmaku(manifest.id, fingerprint), /forbidden/);
  assert.equal(loads, 0);
  await runtime.setPluginEnabled(manifest.id, true);
  const comments = await runtime.fetchDanmaku(manifest.id, fingerprint);
  assert.deepEqual(comments, [
    { timeSeconds: 1.25, text: 'A & B 😀', mode: 'top', color: '#ff0000', source: 'AcFun', level: 2 },
    { timeSeconds: 3, text: 'Hi', mode: 'scroll', color: '#00ff00', source: 'XML' },
    { timeSeconds: 8, text: '<Hello & goodbye>', mode: 'bottom', color: '#0000ff', source: 'XML' },
  ]);
  for (const [kind, pattern] of [['source', 'acFUN'], ['keyword', 'HELLO'], ['mode', 'scroll'], ['below-level', '3'],
    ['regex', '^hi$']] as const) {
    assert.equal((await runtime.filterDanmaku(manifest.id, comments, [{ id: 'one', kind, pattern, enabled: true }])).length, 2);
  }
  for (const sidecarXmlText of ['<i><d></i>', '<html/>', '<!DOCTYPE i><i/>', '<i/><i/>']) {
    await assert.rejects(runtime.fetchDanmaku(manifest.id, { ...fp, sidecarXmlText }), /xml/);
  }
  await runtime.setPluginEnabled(manifest.id, false);
  await assert.rejects(runtime.filterDanmaku(manifest.id, comments, []), /forbidden/);
});

test('prefix digest agrees with RFC MD5 at block boundaries and reads only the first 16 MiB', async () => {
  for (const size of [0, 55, 56, 64, 191, prefixBytes + 97]) {
    const data = Buffer.alloc(size, 0x7d);
    if (size > prefixBytes) data.fill(0x10, prefixBytes);
    class Input extends Blob {
      override slice(start?: number, end?: number) {
        assert.equal(start, 0);
        assert.equal(end, prefixBytes);
        return super.slice(start, end);
      }
      override arrayBuffer(): Promise<ArrayBuffer> { throw new Error('Unbounded media read'); }
    }
    assert.equal(await mediaFingerprint(new Input([data])), createHash('md5').update(data.subarray(0, prefixBytes)).digest('hex'));
  }
});

test('authorized official exact match signs only the documented path and reuses cached comments offline', async () => {
  const paths: string[] = [];
  const values = { service: 'official', appId: 'test-app', appSecret: 'unit-test-only' };
  const ctx = context(async (input, init) => {
    const url = new URL(String(input)), headers = new Headers(init?.headers);
    assert.equal(url.origin, 'https://api.dandanplay.net');
    assert.equal(headers.get('X-AppId'), values.appId);
    assert.match(headers.get('X-Timestamp') ?? '', /^\d+$/);
    assert.equal(headers.get('X-Signature'), createHash('sha256')
      .update(values.appId + headers.get('X-Timestamp') + url.pathname + values.appSecret).digest('base64'));
    assert.equal(headers.has('X-AppSecret'), false);
    assert.equal(init?.credentials, 'omit');
    paths.push(url.pathname);
    if (url.pathname === '/api/v2/match') {
      assert.equal(init?.method, 'POST');
      assert.deepEqual(JSON.parse(String(init?.body)), {
        fileName: 'Moon.S02E03', fileHash: fp.prefixMd5, fileSize: fp.fileSizeBytes, videoDuration: 1800, matchMode: 'hashAndFileName',
      });
      return Response.json({ success: true, isMatched: true, matches: [{ episodeId: 123, animeTitle: 'Moon', episodeTitle: 'Episode 3', shift: 2.5 }] });
    }
    assert.equal(url.pathname, '/api/v2/comment/123');
    assert.equal(url.searchParams.get('withRelated'), 'true');
    return Response.json({ comments: [{ p: '3.25,4,255,[BiliBili]abc', m: 'Good night' }, { p: '-1,1,0,1', m: 'invalid' }] });
  });
  const result = await plugin.findDanmakuMatches(fp, ctx, values, 'match');
  assert.deepEqual(result, { exact: true, matches: [{ id: '123', label: 'Moon · Episode 3', shiftSeconds: 2.5 }] });
  const cues = await plugin.fetchDanmakuComments(fp, ctx, values, result.matches[0]);
  assert.deepEqual(cues, [{ timeSeconds: 5.75, text: 'Good night', mode: 'bottom', color: '#0000ff', source: 'BiliBili' }]);
  const offline = { ...ctx, fetch: async () => { throw new Error('Offline'); } };
  assert.deepEqual(await plugin.findDanmakuMatches(fp, offline, values, 'match'), result);
  assert.deepEqual(await plugin.fetchDanmakuComments(fp, offline, values, result.matches[0]), cues);
  assert.deepEqual(paths, ['/api/v2/match', '/api/v2/comment/123']);
});

test('configured server matches by prefix and falls back to a user-selectable encoded title and episode search', async () => {
  const paths: string[] = [];
  const values = { service: 'misaka', address: 'https://service.invalid/tenant/', token: 'test+key' };
  const ctx = context(async (input, init) => {
    const url = new URL(String(input));
    assert.equal(url.origin, 'https://service.invalid');
    assert.equal(new Headers(init?.headers).has('X-AppId'), false);
    assert.equal(init?.redirect, 'error');
    paths.push(url.pathname);
    if (url.pathname.endsWith('/match')) return Response.json({ isMatched: false, matches: [] });
    assert.equal(url.searchParams.get('anime'), fp.title);
    assert.equal(url.searchParams.get('episode'), '3');
    return Response.json({ animes: [{ animeTitle: 'Season two', episodes: [{ episodeId: 345, episodeTitle: 'Moon rising' }] }] });
  });
  const result = await plugin.findDanmakuMatches(fp, ctx, values, 'match');
  assert.deepEqual(result, { exact: false, matches: [{ id: '345', label: 'Season two · Moon rising', shiftSeconds: 0 }] });
  assert.deepEqual(paths, ['/tenant/api/v1/test%2Bkey/api/v2/match', '/tenant/api/v1/test%2Bkey/api/v2/search/episodes']);
  const forbidden = context(async () => new Response(null, { status: 403 }));
  await assert.rejects(plugin.findDanmakuMatches(fp, forbidden, values, 'match'), /forbidden/);
  const disconnected = context(async () => assert.fail('Unexpected outbound request'));
  for (const bad of [{ service: 'official', appId: 'partial' }, { ...values, token: '' }, { ...values, token: '..' },
    { ...values, address: 'file:///local' }, { ...values, address: 'https://api.dandanplay.net' }]) {
    await assert.rejects(plugin.findDanmakuMatches(fp, disconnected, bad, 'search'), /unauthorized|address/);
  }
});

test('new connections allow optional signing and isolate proxy credentials from saved services', () => {
  const parsed = validateUiSchema(manifest.uiSchema);
  assert.ok(parsed.valid);
  const schema = parsed.schema;
  const defaults = restoreSchemaValues(schema, {});
  const initial = pluginInputValues(schema, defaults);
  assert.deepEqual(Object.keys(initial).sort(), ['corsProxy', 'proxyAppId', 'proxyAppSecret', 'service']);
  assert.equal(initial.proxyAppId, '');
  assert.equal(initial.proxyAppSecret, '');
  assert.equal(initial.service, 'proxy');
  assert.match(String(initial.corsProxy), /^https:\/\/.+\/cors\/$/);
  for (const saved of [{ service: 'official', appId: 'approved', appSecret: 'unit-test-only' },
    { service: 'misaka', address: 'https://service.invalid/tenant', token: 'test', verifyServer: false }]) {
    const restored = restoreSchemaValues(schema, saved);
    assert.deepEqual(pluginInputValues(schema, restored), saved);
    assert.deepEqual(pluginInputValues(schema, { ...restored, service: 'proxy' }), initial);
  }
});

test('a proxy signs only the upstream path, isolates the cache and rejects incomplete credentials', async () => {
  const values = { service: 'proxy', corsProxy: 'https://relay.invalid/cors/', proxyAppId: 'proxy-id', proxyAppSecret: 'unit-test-only' };
  const signed: boolean[] = [];
  const ctx = context(async (input, init) => {
    const url = new URL(String(input)), headers = new Headers(init?.headers);
    const path = '/api/v2/search/episodes';
    assert.equal(url.pathname, '/cors/https://api.dandanplay.net' + path);
    assert.equal(init?.redirect, 'error');
    assert.ok(!JSON.stringify([...headers]).includes(values.proxyAppSecret));
    signed.push(headers.has('X-Signature'));
    if (headers.has('X-Signature')) {
      assert.equal(headers.get('X-AppId'), values.proxyAppId);
      assert.equal(headers.get('X-Signature'), createHash('sha256')
        .update(values.proxyAppId + headers.get('X-Timestamp') + path + values.proxyAppSecret).digest('base64'));
    }
    return Response.json({ animes: [] });
  });
  await plugin.findDanmakuMatches(fp, ctx, { ...values, proxyAppId: '', proxyAppSecret: '' }, 'search');
  await plugin.findDanmakuMatches(fp, ctx, values, 'search');
  for (const field of ['proxyAppId', 'proxyAppSecret']) {
    await assert.rejects(plugin.findDanmakuMatches(fp, ctx, { ...values, [field]: ' ' }, 'search'), /unauthorized/);
  }
  assert.deepEqual(signed, [false, true]);
});

test('anonymous proxy handles both URL forms, match, lookup and comments without forwarding credentials', async () => {
  const prefix = 'https://relay.invalid/cors/';
  const base = prefix + 'https://api.dandanplay.net';
  const ctx = context(async (input, init) => {
    const url = new URL(String(input));
    assert.equal(url.origin, 'https://relay.invalid');
    assert.ok(url.href.startsWith(base + '/api/v2/'));
    assert.equal(init?.credentials, 'omit');
    assert.equal(init?.redirect, 'error');
    assert.equal(init?.referrerPolicy, 'no-referrer');
    const headers = new Headers(init?.headers);
    for (const key of ['authorization', 'cookie', 'x-appid', 'x-signature', 'x-timestamp']) assert.equal(headers.has(key), false);
    if (url.pathname.endsWith('/match')) {
      const body = JSON.parse(String(init?.body));
      assert.equal(body.fileHash, fp.prefixMd5);
      assert.equal(body.fileName, 'Moon.S02E03');
      return Response.json({ isMatched: false, matches: [] });
    }
    if (url.pathname.endsWith('/search/episodes')) {
      assert.equal(url.searchParams.get('anime'), fp.title);
      assert.equal(url.searchParams.get('episode'), '3');
      return Response.json({ animes: [{ animeTitle: fp.title, episodes: [{ episodeId: 31, episodeTitle: 'Pilot' }] }] });
    }
    assert.equal(url.href, base + '/api/v2/comment/31?withRelated=true');
    return Response.json({ comments: [{ p: '3,1,1,uid', m: 'Test' }] });
  });
  const values = { service: 'proxy', corsProxy: prefix, appId: 'old', appSecret: 'old', token: 'old' };
  const result = await plugin.findDanmakuMatches(fp, ctx, values, 'match');
  assert.equal(result.matches[0]?.id, '31');
  const comments = await plugin.fetchDanmakuComments(fp, ctx, { ...values, corsProxy: base }, result.matches[0]);
  assert.equal(comments[0]?.text, 'Test');
  const offline = context(async () => assert.fail('Unexpected outbound request'));
  for (const corsProxy of ['', 'file:///local', 'https://user:pass@relay.invalid', 'https://relay.invalid/?key=1',
    'https://relay.invalid/#hash', 'https://api.dandanplay.net']) {
    await assert.rejects(plugin.findDanmakuMatches(fp, offline, { ...values, corsProxy }, 'search'), /address/);
  }
});

test('streams with no file hash go straight to title and episode search on the official API and its proxy', async () => {
  for (const values of [{ service: 'proxy', corsProxy: 'https://relay.invalid/cors/' },
    { service: 'official', appId: 'approved-test-id', appSecret: 'unit-test-only' }]) {
    const ctx = context(async (input, init) => {
      const url = new URL(String(input));
      assert.ok(url.pathname.endsWith('/api/v2/search/episodes'));
      assert.equal(init?.method, 'GET');
      assert.equal(url.searchParams.get('anime'), 'Moon');
      assert.equal(url.searchParams.get('episode'), '3');
      return Response.json({ animes: [{ animeTitle: 'Moon', episodes: [{ episodeId: 7, episodeTitle: 'Episode 3' }] }] });
    });
    const result = await plugin.findDanmakuMatches({ title: 'Moon', seasonNumber: 2, episodeNumber: 3 }, ctx, values, 'match');
    assert.equal(result.exact, false);
    assert.equal(automaticCommentMatch(result), undefined, 'A bare episode number cannot verify season two');
    assert.equal(result.matches[0]?.id, '7');
  }
});

test('only a single verified title and episode automatically loads, never a manual search result', async () => {
  const values = { service: 'proxy', corsProxy: 'https://relay.invalid/cors/' };
  async function find(name: string, episodes: string[], method: 'match' | 'search' = 'match', seasonNumber = 1) {
    const ctx = context(async () => Response.json({ animes: [{ animeTitle: name,
      episodes: episodes.map((episodeTitle, index) => ({ episodeId: index + 10, episodeTitle })) }] }));
    return plugin.findDanmakuMatches({ title: 'Moon', seasonNumber, episodeNumber: 3 }, ctx, values, method);
  }
  for (const label of ['第３话 旅途', 'S01E03', 'Episode 3', 'EP03', '3']) {
    assert.equal(automaticCommentMatch(await find('moon', [label]))?.id, '10');
  }
  assert.equal(automaticCommentMatch(await find('Moon', ['S02E03'], 'match', 2))?.id, '10');
  for (const candidates of [[], ['第30话'], ['第3.5话'], ['S02E03'], ['Pilot'], ['第3话', '第4话']]) {
    assert.equal(automaticCommentMatch(await find('Moon', candidates)), undefined);
  }
  assert.equal(automaticCommentMatch(await find('Moonlight', ['第3话'])), undefined);
  assert.equal(automaticCommentMatch(await find('Moon', ['第3话'], 'search')), undefined);
  const several = await find('Moon', ['第3话', '第3话 特别篇']);
  assert.equal(automaticCommentMatch({ ...several, exact: true }), undefined);
});

test('Misaka media without a readable original uses name matching and preserves season and duration', async () => {
  const ctx = context(async (_input, init) => {
    assert.deepEqual(JSON.parse(String(init?.body)), { fileName: 'Moon S02E03', fileHash: null,
      fileSize: 0, videoDuration: 1200, matchMode: 'fileNameOnly' });
    return Response.json({ isMatched: true, matches: [{ episodeId: 7, animeTitle: 'Moon', episodeTitle: 'Episode 3' }] });
  });
  const result = await plugin.findDanmakuMatches({ title: 'Moon', seasonNumber: 2, episodeNumber: 3, durationSeconds: 1200,
    fileName: 'https://video.invalid/private?token=redacted' }, ctx,
    { service: 'misaka', address: 'https://service.invalid', token: 'test' }, 'match');
  assert.equal(result.exact, false);
  assert.equal(automaticCommentMatch(result)?.id, '7');
  assert.equal(result.matches[0]?.id, '7');
});

test('configured service verification is opt-in and cached replies are isolated by token', async () => {
  const values = { service: 'misaka', address: 'https://service.invalid/tenant', token: 'first' };
  const paths: string[] = [];
  const ctx = context(async input => {
    const url = new URL(String(input));
    paths.push(url.pathname);
    if (url.pathname.includes('/second/')) return new Response(null, { status: 401 });
    if (url.pathname.endsWith('/version')) return Response.json({ success: true, version: '2.8.7' });
    return Response.json({ animes: [] });
  });
  await plugin.findDanmakuMatches(fp, ctx, values, 'search');
  await plugin.findDanmakuMatches(fp, ctx, { ...values, verifyServer: true }, 'search');
  await assert.rejects(plugin.findDanmakuMatches(fp, ctx, { ...values, token: 'second' }, 'search'), /unauthorized/);
  await assert.rejects(plugin.findDanmakuMatches(fp, ctx, { ...values, token: 'second', verifyServer: true }, 'search'), /unauthorized/);
  assert.deepEqual(paths, ['/tenant/api/v1/first/api/v2/search/episodes', '/tenant/api/v1/first/api/v2/version',
    '/tenant/api/v1/second/api/v2/search/episodes', '/tenant/api/v1/second/api/v2/version']);
});

test('library comment sidecars require the saved connection opt-in and use only the selected item', async () => {
  const paths: string[] = [];
  const id = 'a'.repeat(32);
  const ctx = context(async input => {
    const url = new URL(String(input));
    paths.push(url.pathname);
    if (url.pathname.endsWith('/Users/AuthenticateByName')) return Response.json({ AccessToken: 'test-token', User: { Id: id, Name: 'test' } });
    assert.equal(url.pathname, '/media/api/danmu/' + id + '/raw');
    return new Response('<i/>');
  });
  const values = { address: 'https://library.invalid/media', username: 'test', password: 'unit-test-only' };
  assert.equal((await connectSource(values, ctx)).readDanmakuSidecar, undefined);
  assert.equal((await restoreSource(ctx)).readDanmakuSidecar, undefined);
  await connectSource({ ...values, danmuProbe: true }, ctx);
  const restored = await restoreSource(ctx);
  assert.ok(restored.readDanmakuSidecar);
  assert.equal(paths.some(path => path.includes('/api/danmu/')), false);
  await assert.rejects(restored.readDanmakuSidecar('../another'), /response/);
  assert.equal(await restored.readDanmakuSidecar(id), '<i/>');
  assert.equal(paths.filter(path => path.includes('/api/danmu/')).length, 1);
  await ctx.storage.delete('danmuProbe');
  assert.equal((await restoreSource(ctx)).readDanmakuSidecar, undefined);
});
