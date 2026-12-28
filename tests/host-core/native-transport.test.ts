import assert from 'node:assert/strict';
import test from 'node:test';
import { sourceEndpoint } from '../../packages/host-core/src/source-endpoint.mjs';
import { validatePluginManifest } from '../../packages/plugin-sdk/src/index.ts';
import { requestBody } from '../../apps/web/src/request-body.ts';
import { attachLibraryHost, hostPluginStorage, libraryServicesFromPort, type StorageCommand } from '../../apps/web/src/library-host-port.ts';
import { playbackPluginStorage } from '../../packages/sqlite-engine/src/index.ts';

test('all effect operations keep the account guard across the host bridge and leave local playback independent', async () => {
  const calls: StorageCommand[] = [];
  const store = hostPluginStorage(async command => {
    calls.push(command);
    if (command.operation === 'linkPlaybackPlugin') return command.slotId !== 'retired';
    if (command.operation === 'listKeys') return ['delay'];
    if (command.operation === 'get') return '2';
  });
  const pluginId = 'effect-fixture';
  for (const slotId of ['local', 'library']) {
    const settings = playbackPluginStorage(store, pluginId, slotId);
    await settings.set('delay', '2');
    assert.deepEqual(await settings.listKeys(), ['delay']);
    assert.equal(await settings.get('delay'), '2');
    await settings.delete('delay');
    const requireConnection = slotId !== 'local';
    if (requireConnection) assert.deepEqual(calls.shift(), { operation: 'linkPlaybackPlugin', pluginId, slotId });
    assert.deepEqual(calls.map(c => c.operation), ['set', 'listKeys', 'get', 'delete']);
    for (const command of calls.splice(0)) {
      assert.ok('requireConnection' in command);
      assert.equal(command.requireConnection, requireConnection);
      assert.equal(command.slotId, slotId);
      assert.equal(command.pluginId, pluginId);
    }
  }
  const expired = playbackPluginStorage(store, pluginId, 'retired');
  await assert.rejects(expired.get('delay'), /closed/);
  await assert.rejects(expired.delete('delay'), /closed/);
  assert.deepEqual(calls.splice(0), [{ operation: 'linkPlaybackPlugin', pluginId, slotId: 'retired' }]);
  const login = store.scopedPluginStorage('source-fixture', 'library', true, 4294967297);
  await login.listKeys();
  assert.deepEqual(calls, [{ operation: 'listKeys', slotId: 'library', pluginId: 'source-fixture',
    requireConnection: true, loginRevision: 4294967297 }]);
});

test('fetch implementations without Request.body preserve strings, raw bytes and no payload', async () => {
  for (const payload of ['hello 🎬', '', Uint8Array.of(0, 255), undefined]) {
    const init = { method: 'POST', body: payload };
    const request = new Request('https://host.example', init);
    Object.defineProperty(request, 'body', { value: undefined });
    assert.deepEqual(await requestBody(request, init), payload instanceof Uint8Array ? payload.buffer : payload);
  }
});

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

test('native HTTP cancellation stops only the selected request, then closes outstanding work with the port', async () => {
  const { port1, port2 } = new MessageChannel();
  const base = 'https://service.example';
  const started = [Promise.withResolvers<AbortSignal>(), Promise.withResolvers<AbortSignal>()];
  const stopped = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
  let pending = 0;
  const close = attachLibraryHost(port1, {
    async storage() { throw Error('unexpected'); },
    async fetch(request, signal) {
      if (request.url === base + '/new') return { status: 200, headers: [], body: 'fresh', redirected: false };
      const index = pending++;
      started[index]!.resolve(signal);
      return new Promise<never>((_, reject) => signal.addEventListener('abort', () => {
        stopped[index]!.resolve();
        reject(Error('aborted'));
      }));
    },
  });
  const transport = libraryServicesFromPort(port2).fetchSource(base, 'sample-media');
  const first = new AbortController(), second = new AbortController();
  try {
    const interrupted = assert.rejects(transport(base + '/old', { signal: first.signal }), /superseded/);
    await started[0]!.promise;
    const retired = assert.rejects(transport(base + '/old', { signal: second.signal }), { name: 'AbortError' });
    const other = await started[1]!.promise;
    first.abort(Error('superseded'));
    await interrupted;
    await stopped[0]!.promise;
    assert.equal(other.aborted, false);
    assert.equal(await (await transport(base + '/new')).text(), 'fresh');
    await assert.rejects(transport(base + '/old', { signal: first.signal }), /superseded/);
    assert.equal(pending, 2);
    close();
    await stopped[1]!.promise;
    second.abort();
    await retired;
  } finally { close(); port2.close(); }
});

test('desktop media extraction is scoped to an approved resolver and cancelled with its host port', async () => {
  const pkg = { id: 'media-resolver', name: 'Resolver', version: '1.0.0', slot: 'source', entry: 'index.mjs',
    requiredHostCapabilities: ['sidecarProcess'], sourceCapabilities: ['streamExtractor', 'playback'] };
  assert.equal(validatePluginManifest(pkg).valid, true);
  assert.equal(validatePluginManifest({ ...pkg, sourceCapabilities: ['catalog'] }).valid, false);
  assert.equal(validatePluginManifest({ ...pkg, slot: 'video-mask' }).valid, false);
  const { port1, port2 } = new MessageChannel();
  const base = 'https://service.example/video';
  const address = base + '/media?item=2';
  const aborts = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
  const started = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
  let pending = 0;
  const close = attachLibraryHost(port1, {
    async storage() { throw Error('unexpected'); }, async fetch() { throw Error('unexpected'); },
    async extractors() { return [pkg.id]; },
    async extract(request, signal) {
      assert.equal(request.pluginId, pkg.id);
      assert.equal(request.base, base);
      if (request.url === address) return { title: 'Extracted', formats: [{ url: address }] };
      const index = pending++;
      started[index]!.resolve();
      return new Promise<never>((_, reject) => signal.addEventListener('abort', () => {
        aborts[index]!.resolve();
        reject(Error('aborted'));
      }));
    },
  });
  const host = libraryServicesFromPort(port2);
  const owner = new AbortController();
  const run = (url: string) => host.extract({ pluginId: pkg.id, base, url }, owner.signal);
  try {
    assert.deepEqual(await host.extractors(), [pkg.id]);
    const endpoint = sourceEndpoint({
      async connectSource(_: unknown, context: { extractMedia: typeof run }) {
        const media = await context.extractMedia(address);
        return { serverId: 'service', serverName: media.title, playable: true, async signOut() {} };
      },
    }, {}, () => undefined, () => undefined, undefined, run);
    const connected = await endpoint('connect', [{}, {}]);
    assert.equal(connected.values.serverName, 'Extracted');
    const interrupted = assert.rejects(run(base + '/first'), { name: 'AbortError' });
    await started[0]!.promise;
    owner.abort();
    await interrupted;
    await aborts[0]!.promise;
    const second = new AbortController();
    const stopped = assert.rejects(host.extract({ pluginId: pkg.id, base, url: base + '/second' }, second.signal));
    await started[1]!.promise;
    close();
    await aborts[1]!.promise;
    second.abort();
    await stopped;
  } finally { close(); port2.close(); }
});
