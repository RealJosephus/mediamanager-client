import test from 'node:test';
import assert from 'node:assert/strict';
import { providerAccess } from '../../packages/host-core/src/source-runtime.ts';
import { sourceEndpoint } from '../../packages/host-core/src/source-endpoint.mjs';
import type { PluginManifest } from '../../packages/plugin-sdk/src/index.ts';

const manifest: PluginManifest = {
  id: 'sample-service', name: 'Service', version: '1.0.0', slot: 'source',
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
  assert.equal(providerAccess(manifest, {}).authorize(new URL('https://a.example')), false);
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
