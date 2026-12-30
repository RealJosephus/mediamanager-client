import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import test from 'node:test';
import { providerChannel, type ProviderHttpRequest } from '../../apps/web/src/provider-channel.ts';
import { providerFetch } from '../../apps/web/src/provider-fetch.ts';
import { providerRequests } from '../../apps/web/src/provider-instance.ts';

function access(base: string) {
  const inSlot = (url: URL) => url.origin === base;
  return { primary: base, inSlot, authorize: inSlot };
}

for (const mode of ['paused', 'reading', 'cancel', 'download', 'shutdown']) {
  test('provider HTTP releases a partially read origin through the worker port during ' + mode, { timeout: 8000 }, async t => {
    const disconnected = Promise.withResolvers<void>();
    let requests = 0;
    const server = createServer((request, response) => {
      requests++;
      if (request.url === '/fresh') {
        response.end('current');
        return;
      }
      response.once('close', () => disconnected.resolve());
      response.writeHead(200, { 'Content-Length': 4000, 'Content-Type': 'application/json' });
      response.write('{"Items":[');
    });
    server.listen(0, '127.0.0.1');
    t.after(() => { server.closeAllConnections(); server.close(); });
    await once(server, 'listening');
    const address = server.address();
    assert.ok(address && typeof address !== 'string');
    const base = 'http://127.0.0.1:' + address.port;
    const originals: Response[] = [];
    const http = providerRequests(access(base), {
      async fetch(input, init) {
        const reply = await fetch(input, init);
        originals.push(reply);
        return reply;
      },
    });
    const { port1, port2 } = new MessageChannel();
    const waiting = Promise.withResolvers<void>();
    let reads = 0;
    const host = providerChannel(port1, async (method, [key, request]) => {
      const id = Number(key);
      if (method === 'fetch') return http.start(id, request as ProviderHttpRequest);
      if (method === 'abort') return http.abort(id);
      assert.equal(method, 'read');
      if (++reads === 2) waiting.resolve();
      return http.read(id);
    }, () => assert.fail('Host port failed'));
    const worker = providerChannel(port2, async () => assert.fail('Unexpected provider command'),
      () => assert.fail('Worker port failed'));
    t.after(() => { http.close(); host.close(); worker.close(); });
    const { scopedFetch, takeOriginalBody } = providerFetch(worker.call);
    const controller = new AbortController();
    const response = await scopedFetch(base + '/partial', { signal: controller.signal, redirect: 'error' });
    assert.equal(response.status, 200);
    assert.equal(originals[0]?.body?.locked, true);
    if (mode === 'download') {
      // The host reads unmodified downloads directly for the file writer.
      const original = takeOriginalBody(response);
      assert.ok(original);
      assert.ok((await http.read(original.id))?.length);
      controller.abort();
      original.finish();
      assert.equal(response.body?.locked, false);
    } else {
      const reader = response.body?.getReader();
      assert.ok(reader && (await reader.read()).value?.length);
      if (mode === 'cancel') await reader.cancel();
      else if (mode === 'shutdown') http.close();
      else {
        const reason = Error('replaced');
        const closed = assert.rejects(reader.closed, error => error === reason);
        const pending = mode === 'reading' && assert.rejects(reader.read(), error => error === reason);
        if (pending) await waiting.promise;
        controller.abort(reason);
        await closed;
        if (pending) await pending;
      }
      reader.releaseLock();
    }
    await disconnected.promise;
    assert.equal(originals[0]?.body?.locked, false);
    if (mode === 'shutdown') return;
    const fresh = await scopedFetch(base + '/fresh', { redirect: 'error' });
    assert.equal(await fresh.text(), 'current');
    assert.equal(originals[1]?.body?.locked, false);
    assert.equal(requests, 2);
  });
}

test('a bounded response crosses the provider port once after EOF and still supports cancellation', { timeout: 8000 }, async t => {
  const base = 'https://library.example';
  const entered = Promise.withResolvers<void>(), cancelled = Promise.withResolvers<void>();
  const released = Promise.withResolvers<void>();
  const requests: string[] = [];
  const http = providerRequests(access(base), {
    async fetch(input) {
      const path = new URL(String(input)).pathname;
      const headers = { 'Content-Length': '4', 'Content-Type': 'application/octet-stream' };
      return new Response(new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(Uint8Array.of(1, 2));
          if (path === '/pending' || path === '/invalid-status') return;
          if (path !== '/short') controller.enqueue(Uint8Array.of(3, 4));
          if (path === '/extra') controller.enqueue(Uint8Array.of(5));
          controller.close();
        },
        pull() { if (path === '/pending') entered.resolve(); },
        cancel() {
          if (path === '/pending') cancelled.resolve();
          if (path === '/invalid-status') released.resolve();
        },
      }), { headers });
    },
  });
  const { port1, port2 } = new MessageChannel();
  const host = providerChannel(port1, async (method, [key, request]) => {
    requests.push(method);
    if (method === 'fetch') {
      const options = request as ProviderHttpRequest;
      const meta = await http.start(Number(key), options);
      return options.url === base + '/invalid-status' ? { ...meta, status: 700 } : meta;
    }
    if (method === 'abort') return http.abort(Number(key));
    assert.equal(method, 'read');
    return http.read(Number(key));
  }, () => assert.fail('Host port failed'));
  const worker = providerChannel(port2, async () => assert.fail('Unexpected provider command'), () => assert.fail('Worker port failed'));
  t.after(() => { http.close(); host.close(); worker.close(); });
  const { scopedFetch, takeOriginalBody } = providerFetch(worker.call);
  const init = { bufferResponseBytes: 4 };
  const response = await scopedFetch(base + '/complete', init);
  assert.equal(takeOriginalBody(response), undefined);
  assert.equal(response.headers.get('Content-Type'), 'application/octet-stream');
  assert.deepEqual(new Uint8Array(await response.arrayBuffer()), Uint8Array.of(1, 2, 3, 4));
  assert.deepEqual(requests.splice(0), ['fetch']);
  for (const suffix of ['/short', '/extra']) await assert.rejects(scopedFetch(base + suffix, init), /response/);
  assert.deepEqual(requests.splice(0), ['fetch', 'fetch']);
  const controller = new AbortController();
  const pending = assert.rejects(scopedFetch(base + '/pending', { ...init, signal: controller.signal }), /aborted/);
  await entered.promise;
  controller.abort();
  await Promise.all([pending, cancelled.promise]);
  assert.deepEqual(requests.splice(0), ['fetch', 'abort']);
  await assert.rejects(scopedFetch(base + '/invalid-status'), RangeError);
  await released.promise;
  assert.deepEqual(requests.splice(0), ['fetch', 'abort']);
  const streamed = await scopedFetch(base + '/ordinary');
  assert.deepEqual(new Uint8Array(await streamed.arrayBuffer()), Uint8Array.of(1, 2, 3, 4));
  assert.deepEqual(requests, ['fetch', 'read', 'read', 'read']);
});

test('late, refused and cancelled provider responses never wait for the storage cleanup promise', { timeout: 5000 }, async t => {
  const base = 'https://library.example';
  const late = Promise.withResolvers<Response>();
  const signals: AbortSignal[] = [];
  let releases = 0;
  const stalled = () => new ReadableStream<Uint8Array<ArrayBuffer>>({
    start(controller) { controller.enqueue(Uint8Array.of(42)); },
    cancel() { releases++; return new Promise<void>(() => {}); },
  }, { highWaterMark: 0 });
  const paused = stalled();
  const http = providerRequests(access(base), {
    async fetch(input, init) {
      assert.ok(init?.signal);
      signals.push(init.signal);
      if (input === base + '/late') return late.promise;
      if (input === base + '/blocked') {
        const response = new Response(stalled());
        Object.defineProperty(response, 'redirected', { value: true });
        return response;
      }
      if (input === base + '/paused') return new Response(paused);
      return new Response('fresh');
    },
  });
  t.after(() => http.close());
  const open = (path: string) => http.start(1, {
    url: base + path, method: 'GET', headers: [], redirect: 'error', keepalive: false,
  });
  const old = open('/late');
  http.abort(1);
  await assert.rejects(old, /aborted/);
  await assert.rejects(open('/blocked'), /forbidden/);
  await open('/paused');
  assert.deepEqual(await http.read(1), Uint8Array.of(42));
  const reading = http.read(1);
  http.abort(1);
  const current = open('/new');
  await assert.rejects(reading, /aborted/);
  assert.equal(paused.locked, false);
  late.resolve(new Response(stalled()));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal((await current).status, 200);
  assert.deepEqual(await http.read(1), new TextEncoder().encode('fresh'));
  assert.equal(await http.read(1), null);
  assert.equal(releases, 3);
  assert.deepEqual(signals.map(signal => signal.aborted), [true, true, true, false]);
});
