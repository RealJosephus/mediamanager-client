import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import test from 'node:test';
import { externalLinkImage, pairingImage } from '../../packages/app-state/src/device-qr.ts';
import { createLibraryHub } from '../../packages/app-state/src/library.ts';
import type { SourcePlugin } from '../../packages/plugin-sdk/src/index.ts';

const { PNG } = createRequire(import.meta.url)('pngjs');
const { decodeQR } = createRequire(new URL('../../packages/app-state/package.json', import.meta.url))('qr/decode.js');

test('offline TV sign-in symbols decode to the exact verification URL at all allowed payload sizes', () => {
  for (const size of [32, 116, 400, 1024]) {
    const url = 'https://login.example.org/?q='.padEnd(size, 'a');
    const data = pairingImage(url);
    const png = PNG.sync.read(Buffer.from(data));
    assert.equal(png.width, png.height);
    assert.ok(png.width <= 480);
    assert.equal(decodeQR({ width: png.width, height: png.height, data: new Uint8Array(png.data) }), url);
  }
  assert.throws(() => pairingImage('a'.repeat(1025)));
});

test('external connection QR images decode to the displayed address without network access', () => {
  for (const size of [42, 1024, 2048]) {
    const url = 'https://accounts.example.org/reset?return='.padEnd(size, 'z');
    const data = externalLinkImage(url);
    assert.ok(data);
    const png = PNG.sync.read(Buffer.from(data));
    assert.equal(decodeQR({ width: png.width, height: png.height, data: new Uint8Array(png.data) }), url);
  }
  assert.equal(externalLinkImage('a'.repeat(2049)), undefined);
});

test('scan-only pairing accepts declared HTTPS sites and never forwards challenge internals', async () => {
  const valid = 'https://login.example.org/visit?pair=abc';
  let qrUrl = valid, disposed = 0;
  const plugin: SourcePlugin = {
    manifest: { id: 'scan-source', name: 'Scan', slot: 'source', version: '1.0.0',
      networkOrigins: ['https://login.example.org'], sourceCapabilities: ['deviceSignIn', 'playback'] },
    async connect() { throw Error('Unexpected password request'); },
    async beginDeviceSignIn() {
      return { code: '', qrUrl, privateProof: 'secret', expiresAtMs: Date.now() + 60000, pollIntervalMs: 2000,
        async poll() { return undefined; }, dispose() { disposed++; } };
    },
  };
  const hub = createLibraryHub([plugin], '1');
  const begin = () => hub.beginDeviceSignIn({ pluginId: plugin.manifest.id, values: {}, deviceId: 'player' });
  const challenge = await begin();
  assert.equal(challenge.qrUrl, valid);
  assert.ok(!('privateProof' in challenge));
  await hub.cancelDeviceSignIn(challenge.id);
  for (qrUrl of ['', 'http://login.example.org/', 'https://login.example.org.other/', 'https://user@login.example.org/',
    'https://login.example.org/\n', valid + 'x'.repeat(1024)]) await assert.rejects(begin);
  assert.equal(disposed, 7);
  await hub.close();
});
