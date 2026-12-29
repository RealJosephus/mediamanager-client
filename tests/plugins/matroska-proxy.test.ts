import assert from 'node:assert/strict';
import test from 'node:test';
import { createMemoryBackend, createScopedStorage, type ScopedStorage } from '../../packages/plugin-sdk/src/index.ts';
import { profileMatroskaProxy } from '../../packages/plugins/matroska-proxy.mjs';

const source = 'https://library.example/media', base = 'https://edge.example/live/';
const endpoint = base + 'stream?ticket=opaque.signature';
const selection = { itemId: 'item', mediaSourceId: 'source', playSessionId: 'session', audioStreamIndex: 2, audioStreamIndices: [1, 2],
  directPlayProfile: { Container: 'mkv', VideoCodec: 'h264', AudioCodec: 'flac' } };
const ticket = () => Response.json({ endpoint, audioStreamIndices: [1, 2], expiresAtMs: Date.now() + 3000 });
const store = () => createScopedStorage(createMemoryBackend(), 'source', 'slot');
const create = (transport: typeof fetch, storage: ScopedStorage = store()) =>
  profileMatroskaProxy({ source, userId: 'viewer', deviceId: 'device', storage, token: () => 'secret', transport });

test('ambiguous mounts cannot move a ticket request or stream outside its approved path', async () => {
  let requests = 0;
  const transport: typeof fetch = async input => {
    requests++;
    assert.equal(String(input), source + '%3F%23/mediamanager-proxy/tickets');
    return Response.json({ endpoint: base + '%23%3F/stream?ticket=opaque.signature', audioStreamIndices: [1, 2],
      expiresAtMs: Date.now() + 3000 });
  };
  for (const suffix of ['?', '#', '?#', '\\shard', ' shard', '\tshard', '\r\nshard']) {
    const storage = store(), proxy = create(transport, storage);
    await assert.rejects(proxy.proxyBase(base + 'nested' + suffix), /address/);
    const invalid = profileMatroskaProxy({ source: source + suffix, userId: 'viewer', deviceId: 'device',
      storage, token: () => 'secret', transport });
    await assert.rejects(invalid.proxyBase(base), /address/);
    await storage.set('externalProxy', JSON.stringify({ source, userId: 'viewer', base: base + 'nested' + suffix }));
    assert.equal(await proxy.proxyBase(), null);
    assert.equal(await proxy.prepare(selection), undefined);
  }
  assert.equal(requests, 0);
  const mounted = profileMatroskaProxy({ source: source + '%3F%23', userId: 'viewer', deviceId: 'device',
    storage: store(), token: () => 'secret', transport });
  await mounted.proxyBase(base + '%23%3F');
  assert.equal((await mounted.prepare(selection))?.matroskaWindows?.endpoint, base + '%23%3F/stream?ticket=opaque.signature');
  assert.equal(requests, 1);
  mounted.stop();
});

test('profile tickets cannot introduce extra selectors or ambiguous paths on issuance or renewal', async () => {
  let link = endpoint;
  const proxy = create(async () => Response.json({ endpoint: link, audioStreamIndices: [1, 2], expiresAtMs: Date.now() + 3000 }));
  await proxy.proxyBase(base);
  for (const bad of [endpoint + '&ticket=other.signature', endpoint + '&window=0', endpoint + '#',
    endpoint.replace('/stream', '\\stream'), endpoint.replace('stream', 'str\neam')]) {
    link = bad;
    assert.equal((await proxy.prepare(selection))?.matroskaWindows, undefined);
    link = endpoint;
    assert.equal((await proxy.prepare(selection))?.matroskaWindows?.endpoint, endpoint);
    link = bad;
    assert.equal(await proxy.renew(selection.playSessionId, endpoint), undefined);
  }
  proxy.stop();
});

test('the final consent read cannot outlive the ticket or its account session', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_000_000 });
  for (const change of ['expired', 'account']) {
    const storage = store();
    let credential = 'initial', reads = 0;
    const proxy = profileMatroskaProxy({ source, userId: 'viewer', deviceId: 'device', token: () => credential,
      transport: async () => ticket(), storage: { ...storage, async get(key) {
        const value = await storage.get(key);
        if (++reads === 2) {
          if (change === 'expired') t.mock.timers.tick(3000);
          else credential = 'replacement';
        }
        return value;
      } } });
    await proxy.proxyBase(base);
    assert.equal((await proxy.prepare(selection))?.matroskaWindows, undefined);
    assert.equal(reads, 2);
    assert.equal(await proxy.renew(selection.playSessionId, endpoint), undefined);
    assert.equal((await proxy.prepare(selection))?.matroskaWindows?.endpoint, endpoint);
    proxy.stop();
  }
});

test('a ticket is usable only for the original embedded stream order, including on renewal', async () => {
  const sent: number[][] = [];
  let verified: number[] | undefined;
  const proxy = create(async (_input, options) => {
    sent.push(JSON.parse(String(options?.body)).audioStreamIndices);
    return Response.json({ endpoint, audioStreamIndices: verified, expiresAtMs: Date.now() + 3000 });
  });
  await proxy.proxyBase(base);
  for (const invalid of [[2], [1, 2, 2], [2, 1], [1, 3], [-1, 2], [1.5, 2]]) {
    assert.equal(await proxy.prepare({ ...selection, audioStreamIndices: invalid }), undefined);
  }
  assert.equal(sent.length, 0);
  for (const mismatch of [undefined, [2, 1], [2, 7], [1, 2, 3]]) {
    verified = mismatch;
    const result = await proxy.prepare(selection);
    assert.equal(result?.matroskaWindows, undefined);
    assert.equal(result?.streamStripStats?.deliveryMode, 'server');
  }
  verified = [2, 7];
  const indices = [2, 7];
  const prepared = proxy.prepare({ ...selection, audioStreamIndices: indices });
  indices[0] = 4;
  assert.equal((await prepared)?.matroskaWindows?.endpoint, endpoint);
  verified = [1, 2];
  assert.equal(await proxy.renew(selection.playSessionId, endpoint), undefined);
  assert.deepEqual(sent.slice(-2), [[2, 7], [2, 7]]);
});

test('issuer timeout includes delayed headers and releases any late response without waiting for disposal', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const entered = Promise.withResolvers<AbortSignal>(), pending = Promise.withResolvers<Response>();
  const discarded = Promise.withResolvers<void>();
  const proxy = create(async (_input, init) => { entered.resolve(init!.signal!); return pending.promise; });
  await proxy.proxyBase(base);
  const preparing = proxy.prepare(selection);
  const signal = await entered.promise;
  t.mock.timers.tick(7999);
  assert.equal(signal.aborted, false);
  t.mock.timers.tick(1);
  assert.equal((await preparing)?.streamStripStats?.deliveryMode, 'server');
  assert.equal(signal.aborted, true);
  pending.resolve(new Response(new ReadableStream({ cancel() { discarded.resolve(); return new Promise<void>(() => {}); } })));
  await discarded.promise;
  assert.equal(await proxy.renew(selection.playSessionId, endpoint), undefined);
});

test('a stalled or oversized ticket body cannot block playback or replace an approved endpoint', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  for (const mode of ['stall', 'declared', 'chunked', 'denied']) {
    const reading = Promise.withResolvers<void>(), discarded = Promise.withResolvers<void>();
    const proxy = create(async () => new Response(new ReadableStream({
      start(controller) {
        if (mode === 'chunked') {
          controller.enqueue(new Uint8Array(64 * 1024));
          controller.enqueue(new Uint8Array(1));
        }
      },
      pull() { reading.resolve(); },
      cancel() { discarded.resolve(); return new Promise<void>(() => {}); },
    }), { status: mode === 'denied' ? 403 : 200, headers: mode === 'declared' ? { 'Content-Length': '65537' } : {} }));
    await proxy.proxyBase(base);
    const preparing = proxy.prepare(selection);
    if (mode === 'stall') { await reading.promise; t.mock.timers.tick(8000); }
    assert.equal((await preparing)?.streamStripStats?.deliveryMode, 'server', mode);
    await discarded.promise;
    assert.equal(await proxy.renew(selection.playSessionId, endpoint), undefined);
  }
});

test('a timed-out renewal cannot overwrite the next successful lease', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const entered = Promise.withResolvers<void>(), late = Promise.withResolvers<Response>();
  const next = base + 'stream?ticket=next.signature';
  let calls = 0;
  const proxy = create(async () => {
    if (++calls === 1) return ticket();
    if (calls === 2) { entered.resolve(); return late.promise; }
    return Response.json({ endpoint: next, audioStreamIndices: [1, 2], expiresAtMs: Date.now() + 200000 });
  });
  await proxy.proxyBase(base);
  assert.equal((await proxy.prepare(selection))?.matroskaWindows?.endpoint, endpoint);
  const pending = proxy.renew('session', endpoint);
  await entered.promise;
  t.mock.timers.tick(8000);
  assert.equal(await pending, undefined);
  assert.equal((await proxy.renew('session', endpoint))?.endpoint, next);
  late.resolve(ticket());
  await new Promise(resolve => setImmediate(resolve));
  assert.equal((await proxy.renew('session', endpoint))?.endpoint, next);
  assert.equal(calls, 3);
  proxy.stop();
});

test('withdrawal cancels coalesced renewals and closes the slot before the settings write completes', async () => {
  const storage = store(), entered = Promise.withResolvers<AbortSignal>(), renewed = Promise.withResolvers<Response>();
  const hold = Promise.withResolvers<void>(), late = Promise.withResolvers<void>();
  let blocked = false, calls = 0;
  const proxy = create(async (_input, init) => {
    if (++calls === 1) return ticket();
    entered.resolve(init!.signal!);
    return renewed.promise;
  }, { ...storage, async set(key, value) { if (blocked) await hold.promise; await storage.set(key, value); } });
  await proxy.proxyBase(base);
  assert.equal((await proxy.prepare(selection))?.matroskaWindows?.endpoint, endpoint);
  const renewals = [proxy.renew('session', endpoint), proxy.renew('session', endpoint)];
  const signal = await entered.promise;
  blocked = true;
  const withdrawing = proxy.proxyBase(null);
  assert.equal(signal.aborted, true);
  assert.deepEqual(await Promise.all(renewals), [undefined, undefined]);
  assert.equal(await proxy.proxyBase(), null);
  assert.equal(await proxy.prepare(selection), undefined);
  assert.equal(calls, 2);
  renewed.resolve(new Response(new ReadableStream({ cancel() { late.resolve(); } })));
  await late.promise;
  hold.resolve();
  await withdrawing;
  assert.equal(await proxy.renew('session', endpoint), undefined);
  assert.equal(await storage.get('externalProxy'), 'false');
});

test('failed withdrawals stay closed until a new explicit approval and settings commit in caller order', async () => {
  const storage = store(), hold = Promise.withResolvers<void>(), entered = Promise.withResolvers<void>();
  let fail = false, block = false, calls = 0;
  const proxy = create(async () => { calls++; return ticket(); }, {
    ...storage, async set(key, value) {
      if (fail) throw Error('write failed');
      if (block && value !== 'false') { entered.resolve(); await hold.promise; }
      await storage.set(key, value);
    },
  });
  await proxy.proxyBase(base);
  fail = true;
  await assert.rejects(proxy.proxyBase(null), /write failed/);
  assert.equal(await proxy.prepare(selection), undefined);
  fail = false;
  block = true;
  const approval = proxy.proxyBase(base);
  await entered.promise;
  const withdrawal = proxy.proxyBase(null);
  assert.equal(await proxy.prepare(selection), undefined);
  hold.resolve();
  await Promise.all([approval, withdrawal]);
  assert.equal(await storage.get('externalProxy'), 'false');
  assert.equal(await proxy.proxyBase(), null);
  assert.equal(calls, 0);
  await proxy.proxyBase(base);
  assert.equal((await proxy.prepare(selection))?.matroskaWindows?.endpoint, endpoint);
  assert.equal(calls, 1);
  proxy.stop();
});

test('stopping an unresponsive consent read prevents late ticket issuance, including when a session id is reused', async () => {
  const storage = store(), hold = Promise.withResolvers<void>(), entered = Promise.withResolvers<void>();
  let blocked = true, calls = 0;
  const proxy = create(async () => { calls++; return ticket(); }, {
    ...storage, async get(key) {
      if (blocked) { entered.resolve(); await hold.promise; }
      return storage.get(key);
    },
  });
  await proxy.proxyBase(base);
  const first = proxy.prepare(selection);
  await entered.promise;
  proxy.stop();
  assert.equal(await first, undefined);
  blocked = false;
  assert.equal((await proxy.prepare(selection))?.matroskaWindows?.endpoint, endpoint);
  hold.resolve();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(calls, 1);
  proxy.stop();
});
