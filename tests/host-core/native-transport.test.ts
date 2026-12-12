import assert from 'node:assert/strict';
import test from 'node:test';
import { attachLibraryHost, libraryServicesFromPort } from '../../apps/web/src/library-host-port.ts';

test('native service calls preserve the plugin identity, text and exact binary boundaries', async () => {
  const { port1, port2 } = new MessageChannel();
  const base = 'https://host.example/media';
  let calls = 0;
  const close = attachLibraryHost(port1, {
    async storage() { throw Error('unexpected'); },
    async fetch(request) {
      calls++;
      assert.equal(request.pluginId, 'sample-media');
      assert.equal(request.base, base);
      assert.equal(request.url, base + '/payload');
      assert.equal(request.method, 'POST');
      assert.equal(request.follow, false);
      if (calls === 1) {
        assert.equal(request.body, 'text 🎬');
        assert.equal(request.binary, undefined);
        return { status: 201, body: request.body, headers: [], redirected: false };
      }
      assert.equal(request.body, undefined);
      assert.equal(request.binary, 'AP+A');
      return { status: 200, binary: request.binary, body: null, headers: [['x-mode', 'data']], redirected: false };
    },
  });
  const transport = libraryServicesFromPort(port2).fetchSource(base, 'sample-media');
  try {
    const url = base + '/payload';
    const opts = { method: 'POST', redirect: 'error' } as const;
    const text = await transport(url, { ...opts, body: 'text 🎬' });
    assert.equal(text.status, 201);
    assert.equal(await text.text(), 'text 🎬');
    const bytes = Uint8Array.of(7, 0, 255, 128, 42).subarray(1, 4);
    const binary = await transport(url, { ...opts, body: bytes });
    assert.equal(binary.url, url);
    assert.equal(binary.headers.get('x-mode'), 'data');
    assert.deepEqual(new Uint8Array(await binary.arrayBuffer()), bytes);
    await assert.rejects(transport(url, { ...opts, body: new Uint8Array(1024 * 1024 + 1) }), /size/);
    assert.equal(calls, 2);
  } finally { close(); port2.close(); }
});
