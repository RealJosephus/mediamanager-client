import assert from 'node:assert/strict';
import test from 'node:test';
import { detectServer } from '../../packages/app-state/src/server-probe.ts';
import { validatePluginManifest, type SourcePlugin } from '../../packages/plugin-sdk/src/index.ts';

function source(id: string, name: string, alternatePrefix?: string): SourcePlugin['manifest'] {
  return { id, version: '1.0.0', slot: 'source', name, entry: 'index.mjs', serverProbe: {
    path: 'ping', names: [name], alternatePrefix, info: { path: 'public', product: 'product', name: 'label' },
  } };
}

const plugins = [source('first', 'Alpha', 'legacy'), source('second', 'Beta')];
const base = 'https://media.example.test/sub';

async function probe(address: string, responses: Record<string, string>, sources = plugins) {
  const calls: string[] = [];
  const result = await detectServer(address, sources, () => async (input, init) => {
    const url = new URL(String(input));
    assert.equal(url.origin, new URL(address).origin);
    assert.equal(init?.method, 'GET');
    assert.equal(init?.credentials, 'omit');
    assert.equal(init?.redirect, 'error');
    assert.equal(init?.headers, undefined);
    assert.equal(init?.body, undefined);
    calls.push(url.pathname);
    const value = responses[url.pathname];
    return new Response(value, { status: value === undefined ? 404 : 200 });
  });
  return { result, calls };
}

test('product probes share anonymous requests, understand raw and JSON replies and respect the base path', async () => {
  for (const body of ['Beta', ' "beta" ']) {
    const address = base + '/';
    assert.deepEqual(await probe(address, { '/sub/ping': body }), {
      result: { id: 'second', address }, calls: ['/sub/public', '/sub/ping'],
    });
  }
  assert.deepEqual(await probe(base, { '/sub/public': '{"product":"Alpha","label":"Cinema"}' }), {
    result: { id: 'first', address: base, serverName: 'Cinema' }, calls: ['/sub/public'],
  });
  assert.deepEqual((await probe(base, { '/sub/public': '{"label":"Alpha"}', '/sub/ping': 'Beta' })).result,
    { id: 'second', address: base, serverName: 'Alpha' });
});

test('alternate routes require a product match and a canonical result reports its actual base', async () => {
  assert.deepEqual((await probe(base + '/legacy', { '/sub/legacy/ping': 'Beta' })).result,
    { id: 'second', address: base + '/legacy' });
  assert.deepEqual((await probe(base + '/legacy', { '/sub/public': '{"product":"Beta"}' })).result,
    { id: 'second', address: base + '/' });
  assert.deepEqual((await probe(base, { '/sub/legacy/ping': 'Alpha' })).result, { id: 'first', address: base });
  assert.equal((await probe(base + '/legacy', { '/sub/legacy/public': '{"name":"Alpha"}' })).result, undefined);
  assert.equal((await probe(base + '/custom', { '/sub/ping': 'Beta' })).result, undefined);
});

test('unknown, ambiguous and disabled products cannot select a plugin', async () => {
  assert.equal((await probe(base, { '/sub/ping': '<p>Beta</p>', '/sub/public': '{"version":42}' })).result, undefined);
  assert.equal((await probe(base, { '/sub/ping': 'Beta' }, [plugins[0]!])).result, undefined);
  assert.equal((await probe(base, { '/sub/ping': 'Alpha' }, [...plugins, source('third', 'Alpha')])).result, undefined);
  assert.deepEqual(await probe(base, {}, []), { result: undefined, calls: [] });
});

test('detection releases stalled headers and bodies and never accepts a response after the deadline', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const headers = Promise.withResolvers<Response>();
  const calls: string[] = [];
  const first = detectServer(base, plugins, () => async input => {
    calls.push(String(input));
    return headers.promise;
  });
  t.mock.timers.tick(5000);
  assert.equal(await first, undefined);
  const late = Promise.withResolvers<void>();
  headers.resolve(new Response(new ReadableStream({ cancel() { late.resolve(); } })));
  await late.promise;
  const reading = Promise.withResolvers<void>();
  let cancelled = false;
  const second = detectServer(base, plugins, () => async input => {
    calls.push(String(input));
    return new Response(new ReadableStream({
      start(controller) { controller.enqueue(new TextEncoder().encode('{"product":"Alpha"}')); },
      pull() { reading.resolve(); },
      cancel() { cancelled = true; },
    }));
  });
  await reading.promise;
  t.mock.timers.tick(5000);
  assert.equal(await second, undefined);
  assert.equal(cancelled, true);
  assert.deepEqual(calls, [base + '/public', base + '/public']);
});

test('cancelling discovery drops late matches and stops all remaining probe paths', async () => {
  const source = new AbortController();
  const late = Promise.withResolvers<Response>();
  const called: string[] = [];
  const opening = detectServer(base, plugins, () => async (input, init) => {
    called.push(String(input));
    assert.ok(init?.signal);
    return late.promise;
  }, source.signal);
  assert.deepEqual(called, [base + '/public']);
  source.abort();
  assert.equal(await opening, undefined);
  const closed = Promise.withResolvers<void>();
  late.resolve(new Response(new ReadableStream({
    start(target) { target.enqueue(new TextEncoder().encode('{"product":"Alpha"}')); },
    cancel() { closed.resolve(); },
  })));
  await closed.promise;
  assert.deepEqual(called, [base + '/public']);
  assert.equal(await detectServer(base, plugins, () => { throw Error('unexpected network request'); }, source.signal), undefined);
});

test('oversized anonymous replies are cancelled before trying a smaller advertised probe', async () => {
  for (const declared of [true, false]) {
    let cancelled = false;
    const result = await detectServer(base, plugins, () => async input => {
      if (String(input).endsWith('/ping')) {
        assert.equal(cancelled, true);
        return new Response('Beta');
      }
      return new Response(new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('{"product":"Alpha"}'));
          controller.enqueue(new Uint8Array(65536).fill(32));
        },
        cancel() { cancelled = true; },
      }), { headers: declared ? { 'Content-Length': '65555' } : {} });
    });
    assert.deepEqual(result, { id: 'second', address: base });
  }
});

test('only an explicit boolean on the matched public product advertises first use', async () => {
  const first = source('first', 'Alpha');
  const info = first.serverProbe!.info!;
  info.setupComplete = 'ready';
  const declared = [first, plugins[1]!];
  assert.equal(validatePluginManifest(first).valid, true);
  const match = { id: 'first', address: base };
  for (const ready of [false, true, 'false', 0, null, undefined]) {
    const body = JSON.stringify({ product: 'Alpha', ready });
    assert.deepEqual((await probe(base, { '/sub/public': body }, declared)).result,
      ready === false ? { ...match, setupRequired: true } : match);
    assert.deepEqual((await probe(base, { '/sub/public': body })).result, match);
  }
  assert.deepEqual((await probe(base, { '/sub/public': '{"ready":false}', '/sub/ping': 'Alpha' }, declared)).result, match);
  assert.deepEqual((await probe(base, { '/sub/public': '{"product":"Beta","ready":false}' }, declared)).result,
    { id: 'second', address: base });
  info.setupComplete = 'nested.ready';
  assert.equal(validatePluginManifest(first).valid, false);
});

test('server probes reject unsafe endpoints and manifest paths', async () => {
  for (const address of [base + '?', base + '#', base + '?#', base + '?q=1', base + '#x', 'ftp://example.test', 'https://user@example.test']) {
    await assert.rejects(detectServer(address, plugins, () => { throw Error('unexpected network request'); }), /address/);
  }
  const manifest = plugins[0]!;
  assert.ok(validatePluginManifest(manifest).valid);
  for (const value of ['../info', 'https://another.example.test', '/root', 'info?token=1', 'user/%2e%2e']) {
    for (const patch of [{ path: value }, { alternatePrefix: value }, { info: { path: value, product: 'product', name: 'label' } }]) {
      assert.equal(validatePluginManifest({ ...manifest, serverProbe: { ...manifest.serverProbe, ...patch } }).valid, false);
    }
  }
});
