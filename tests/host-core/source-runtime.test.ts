import test from 'node:test';
import assert from 'node:assert/strict';
import { providerAccess } from '../../packages/host-core/src/source-runtime.ts';
import { sourceEndpoint } from '../../packages/host-core/src/source-endpoint.mjs';
import { validatePluginManifest, type PluginManifest } from '../../packages/plugin-sdk/src/index.ts';

const manifest: PluginManifest = {
  id: 'sample-service', name: 'Service', version: '1.0.0', slot: 'source', entry: 'index.mjs',
  networkOrigins: ['https://catalog.example'],
};

test('restored accounts keep their mount and grant no slot credentials to extra origins', () => {
  const access = providerAccess(manifest, { address: 'https://other.example' }, { address: 'https://a.example/mount/' });
  for (const path of ['/mount', '/mount/', '/mount/albums?search=blue']) {
    const url = new URL(path, 'https://a.example');
    assert.ok(access.inSlot(url));
    assert.ok(access.authorize(url));
  }
  for (const address of ['https://a.example/mounted', 'https://a.example/mount/%2E%2e/private',
    'https://user@a.example/mount', 'https://a.example:8080/mount', 'http://a.example/mount',
    'https://other.example', 'https://catalog.example.invalid', 'file:///mount']) {
    assert.equal(access.authorize(new URL(address)), false, address);
  }
  const catalog = new URL('https://catalog.example/details');
  assert.equal(access.inSlot(catalog), false);
  assert.ok(access.authorize(catalog));
  assert.throws(() => providerAccess(manifest, { address: 'https://user:pass@a.example' }), /address/);
  for (const suffix of ['?', '#', '?#']) {
    assert.throws(() => providerAccess(manifest, { address: 'https://a.example/mount' + suffix }), /address/);
    assert.throws(() => providerAccess(manifest, {}, { address: 'https://a.example/mount' + suffix }), /address/);
  }
  const encoded = providerAccess(manifest, { address: 'https://a.example/one%3Ftwo%23' });
  assert.ok(encoded.inSlot(new URL('https://a.example/one%3Ftwo%23/items')));
  assert.equal(encoded.inSlot(new URL('https://a.example/items')), false);
  assert.equal(providerAccess(manifest, {}).authorize(new URL('https://a.example')), false);
});

test('native player agents are literal media options and confer no API header privileges', () => {
  const pkg = { ...manifest, nativeMediaUserAgent: 'Player/1 (Linux;Android 13) Media/1.0' };
  assert.equal(validatePluginManifest(pkg).valid, true);
  for (const nativeMediaUserAgent of ['', 'a'.repeat(201), 'player\r\nX-Test: 1', 'a,pause=yes', 'a"b', 'a%12%']) {
    assert.equal(validatePluginManifest({ ...pkg, nativeMediaUserAgent }).valid, false);
  }
  const base = 'https://library.example';
  const { authorize } = providerAccess(pkg, { address: base });
  assert.equal(authorize(new URL(base), new Headers({ 'User-Agent': pkg.nativeMediaUserAgent })), false);
});

test('a compiled API identity grants neither a custom request header nor media options', () => {
  const nativeApiUserAgent = 'Mozilla/5.0 (Linux; Android 10; K; wv) (KHTML, like Gecko)';
  const pkg = { ...manifest, nativeApiUserAgent };
  assert.ok(validatePluginManifest(pkg).valid);
  for (const value of ['', ' ', ' Agent', 'Agent ', 'a'.repeat(201), 'x\r\nCookie: 1', 'a=1', '%12', 5]) {
    assert.equal(validatePluginManifest({ ...pkg, nativeApiUserAgent: value }).valid, false);
  }
  assert.equal(validatePluginManifest({ ...pkg, slot: 'workspace' }).valid, false);
  assert.equal(validatePluginManifest({ ...pkg, requestHeaders: ['user-agent'], requiredHostCapabilities: ['rawHttpHeaders'] }).valid, false);
  assert.equal(providerAccess(pkg, {}).authorize(new URL('https://catalog.example'), new Headers({ 'User-Agent': nativeApiUserAgent })), false);
});

test('source-issued cookies are limited to named fields at one declared native origin', () => {
  const origin = 'https://catalog.example';
  const pkg: PluginManifest = { ...manifest, requiredHostCapabilities: ['rawHttpHeaders'], mediaReferrer: origin,
    sessionCookies: { origin, names: ['session'] } };
  assert.equal(validatePluginManifest(pkg).valid, true);
  for (const change of [{ requiredHostCapabilities: [] }, { networkOrigins: [] }, { mediaReferrer: origin + '/item' },
    { sessionCookies: { origin, names: ['session', 'session'] } }, { sessionCookies: { origin, names: ['invalid='] } }]) {
    assert.equal(validatePluginManifest({ ...pkg, ...change }).valid, false);
  }
  const { authorize } = providerAccess(pkg, { address: 'https://library.example' });
  const api = new URL(origin + '/movie');
  const values = { session: 'opaque%2Fvalue==' };
  assert.ok(authorize(api, undefined, false, values));
  assert.ok(!authorize(api, undefined, true, values));
  assert.ok(!authorize(new URL('https://library.example'), undefined, false, values));
  assert.ok(!authorize(api, new Headers({ Cookie: 'session=first' })));
  for (const value of ['a,b', 'try;other=1', 'x\r\nHost: y', 'x\\y', 'x'.repeat(4097)]) {
    assert.ok(!authorize(api, undefined, false, { session: value }));
  }
  assert.ok(!authorize(api, undefined, false, { other: values.session }));
});

test('protocol extension headers and static origins are validated per plugin and account', () => {
  const pkg = { ...manifest, requestHeaders: ['x-signature'], responseHeaders: ['x-mode'] };
  assert.equal(validatePluginManifest(pkg).valid, true);
  const api = new URL('https://catalog.example/v1/movies');
  const access = providerAccess(pkg, { address: 'https://catalog.example/v1' });
  assert.equal(access.authorize(new URL('/v2', api)), false);
  assert.ok(access.authorize(api, new Headers({ 'X-Signature': 'ok', 'If-Match': '"1"' })));
  assert.equal(providerAccess(manifest, {}).authorize(api, new Headers({ 'X-Signature': 'ok' })), false);
  assert.equal(access.authorize(api, new Headers({ 'X-Mode': 'outbound' })), false);
  for (const bad of [['x-id', 'x-id'], ['Host'], ['x-foo:bar'], ['user-agent'], ['x-forwarded-host'],
    ['origin'], ['proxy-authorization'], ['cookie'], ['set-cookie'], ['sec-fetch-site'], ['content-length'], [0]]) {
    for (const field of ['requestHeaders', 'responseHeaders']) assert.equal(validatePluginManifest({ ...pkg, [field]: bad }).valid, false);
  }
  assert.equal(validatePluginManifest({ ...pkg, requestHeaders: ['user-agent'], requiredHostCapabilities: ['rawHttpHeaders'] }).valid, true);
});

test('only explicitly declared signed GET resources may delegate delivery', () => {
  const prefix = 'https://catalog.example/v1/comment/';
  const headers = ['x-signature'];
  const pkg = { ...manifest, requestHeaders: [...headers, 'x-token'], deliveryRedirects: [{ prefix, headers }] };
  const checked = validatePluginManifest(pkg);
  assert.ok(checked.valid, !checked.valid ? checked.errors.join(', ') : undefined);
  const api = new URL(prefix + '31?withRelated=true');
  const { authorize } = providerAccess(pkg, { address: 'https://other.example' });
  assert.ok(authorize(api, new Headers({ accept: 'application/json', 'x-signature': 'signed' }), true));
  assert.equal(providerAccess(manifest, {}).authorize(api, undefined, true), false);
  for (const other of ['x-token', 'authorization', 'range', 'content-type']) {
    assert.equal(authorize(api, new Headers({ [other]: 'private' }), true), false, other);
  }
  for (const address of ['31%2Fmore', '../search', '31/more', '', 'https://other.example/v1/comment/31']) {
    assert.equal(authorize(new URL(address, prefix), undefined, true), false, address);
  }
  for (const rule of [null, { prefix }, { prefix, headers: ['x-other'] }, { prefix, headers: ['authorization'] },
    ...['https://other.example/api/', 'https://catalog.example/', prefix + '?', prefix + '../', prefix + '*/',
      prefix.slice(0, -1), prefix + '%2f/', prefix + 'a#b/'].map(prefix => ({ prefix, headers }))]) {
    assert.equal(validatePluginManifest({ ...pkg, deliveryRedirects: [rule] }).valid, false, JSON.stringify(rule));
  }
});

test('the endpoint exposes only SDK members, preserves optional arguments and bounds download pulls', async () => {
  const session = {
    serverId: 'test', serverName: 'Server', token: 'private', playable: true,
    async signOut() {}, async internalOnly() {},
    async browseMovies(limit = 18) { return limit; },
    async openDownload() { return new Response(new Uint8Array(65539).fill(17)); },
  };
  const invoke = sourceEndpoint({ connectSource: () => session }, {}, () => undefined, (chunk: Uint8Array) => chunk);
  const description = await invoke('connect', [{}, {}]);
  assert.deepEqual(description.values, { serverId: 'test', serverName: 'Server', playable: true });
  assert.equal(description.methods.includes('internalOnly'), false);
  for (const key of ['internalOnly', 'toString', 'constructor', 'token']) {
    await assert.rejects(invoke('invoke', [0, key, []]), /unsupported/);
  }
  assert.equal(await invoke('invoke', [0, 'browseMovies', [[]]]), 18);
  await invoke('invoke', [1, 'openDownload', [['a'], ['b'], [{}]]]);
  assert.equal((await invoke('readDownload', [1])).byteLength, 65536);
  assert.deepEqual(await invoke('readDownload', [1]), Uint8Array.of(17, 17, 17));
  assert.equal(await invoke('readDownload', [1]), null);
  await invoke('finishDownload', [1, false]);
  await assert.rejects(invoke('readDownload', [1]), /closed/);
});

test('aborting one sidecar read leaves concurrent operations and the parent session intact', async () => {
  const session = {
    readDanmakuSidecar(item: string, signal: AbortSignal) {
      return new Promise(resolve => signal.addEventListener('abort', () => resolve(item)));
    },
  };
  const invoke = sourceEndpoint({ restoreSource: () => session }, {}, () => undefined, () => undefined);
  await invoke('restore', [{}, {}]);
  const first = invoke('invoke', [1, 'readDanmakuSidecar', [['a']]]);
  const second = invoke('invoke', [2, 'readDanmakuSidecar', [['b']]]);
  await invoke('abortOperation', [2]);
  assert.equal(await second, 'b');
  await invoke('abortOperation', [1]);
  assert.equal(await first, 'a');
});

test('isolated list edits receive separate cancellation signals without serializing them into plugin data', async () => {
  const write = (revision: string, change: { name: string }, signal: AbortSignal) =>
    new Promise(resolve => signal.addEventListener('abort', () => resolve([revision, change.name])));
  const session = { editCollection: write, editPlaylist: write };
  const invoke = sourceEndpoint({ restoreSource: () => session }, {}, () => undefined, () => undefined);
  await invoke('restore', [{}, {}]);
  const first = invoke('invoke', [1, 'editCollection', [['r1'], [{ name: 'Films' }]]]);
  const second = invoke('invoke', [2, 'editPlaylist', [['r2'], [{ name: 'Clips' }]]]);
  await invoke('abortOperation', [2]);
  assert.deepEqual(await second, ['r2', 'Clips']);
  await invoke('abortOperation', [1]);
  assert.deepEqual(await first, ['r1', 'Films']);
});
