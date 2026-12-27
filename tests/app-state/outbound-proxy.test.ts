import assert from 'node:assert/strict';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import {
  bypassOutboundProxy, defaultOutboundProxy, normalizeOutboundProxy, withProxyCredentials,
} from '../../packages/app-state/src/outbound-proxy.ts';
import { proxyPac } from '../../apps/web/src/proxy-pac.ts';
import { createRealtimeSockets, setRealtimeSocketFactory } from '../../packages/app-state/src/realtime-sockets.ts';

const manual = { mode: 'manual', url: 'https://Gateway.Example:443/', bypass: 'EXAMPLE.org, .lab.test, *.images.test, example.org,\n192.168.4.0/23, 2001:db8:0:1::/64, [::2]:1234, cdn.test:443' } as const;

test('proxy preferences canonicalize origins, credentials and bypass rules without implicit fallback', () => {
  const valid = normalizeOutboundProxy(manual);
  assert.equal(valid.url, 'https://gateway.example');
  assert.equal(valid.bypass, 'example.org,.lab.test,*.images.test,192.168.4.0/23,2001:db8:0:1::/64,[::2]:1234,cdn.test:443');
  assert.deepEqual(normalizeOutboundProxy({ ...valid, mode: 'system' }), defaultOutboundProxy);
  assert.deepEqual(normalizeOutboundProxy({ ...valid, mode: 'direct' }), { mode: 'direct', url: '', bypass: '' });
  assert.throws(() => normalizeOutboundProxy({ mode: 'auto' }));
  const auth = { ...valid, url: 'http://user:p%40ss%3Aword@proxy.example:3128' };
  assert.deepEqual(normalizeOutboundProxy(auth), auth);
  assert.throws(() => proxyPac(auth), /credentials/);
  for (const url of ['', 'http://', 'http://bad:0', 'http://bad:65536', 'http://foo:abc',
    'https://x/path', 'https://bad#', 'http://bad?', 'file:///local', 'http://foo%0A:leak@a',
    'http://:leak@a', 'http://name:leak%xx@a', 'http://x\\@a', 'http://u:leak@@host', 'https://x:\n9000']) {
    assert.throws(() => normalizeOutboundProxy({ ...manual, url }), { message: 'Invalid outbound proxy configuration' });
  }
  for (const bypass of ['https://foo', '*.foo/path', '.example:0', '1.2.3.4/33', '::/129', 'host/8', 'a:65536',
    '*.127.0.0.1', 'user@host', 'undefined());', 'foo#bar', 'a..b', 'test:abc']) {
    assert.throws(() => normalizeOutboundProxy({ ...manual, bypass }));
  }
});

test('only reuse proxy credentials with the original scheme, port and host', () => {
  const empty = { username: '', password: '', forget: false };
  const credentials = { ...empty, username: 'a@b', password: 'a:% #/?' };
  const saved = withProxyCredentials(manual, credentials);
  assert.equal(saved.url, 'https://a%40b:a%3A%25%20%23%2F%3F@gateway.example');
  const stored = new URL(saved.url);
  assert.deepEqual(withProxyCredentials(manual, empty, stored), saved);
  assert.deepEqual(withProxyCredentials(saved, empty), saved);
  assert.deepEqual(withProxyCredentials(manual, { ...empty, forget: true }, stored), normalizeOutboundProxy(manual));
  for (const url of ['https://other.example', 'https://gateway.example:3128', 'http://gateway.example:443']) {
    assert.equal(withProxyCredentials({ ...manual, url }, empty, stored).url, url);
  }
  assert.throws(() => withProxyCredentials(saved, credentials));
  assert.throws(() => withProxyCredentials(manual, { ...credentials, username: 'a:b' }));
  assert.throws(() => withProxyCredentials(manual, { ...credentials, username: '' }));
});

test('exported PAC and client routing agree on HTTP, TLS and socket destinations without DNS lookups', () => {
  const settings = normalizeOutboundProxy(manual);
  const route = runInNewContext(proxyPac(settings) + '\nFindProxyForURL') as (url: string, host: string) => string;
  for (const [direct, addresses] of [
    [true, ['http://localhost', 'https://ui.localhost', 'ws://127.22.3.1', 'wss://[::1]', 'https://[::ffff:127.1.2.3]',
      'https://EXAMPLE.org.', 'https://lab.test', 'http://a.lab.test', 'https://b.images.test', 'http://192.168.5.255',
      'https://[2001:db8:0:1::5]', 'ws://[::2]:1234', 'wss://cdn.test', 'http://cdn.test:443']],
    [false, ['https://a.example.org', 'https://notlab.test', 'https://images.test', 'http://192.168.6.1',
      'https://[2001:db8:0:2::1]', 'http://[::2]:80', 'ws://cdn.test', 'https://cdn.test:9443', 'http://127.test']],
  ] as const) {
    for (const href of addresses) {
      const url = new URL(href);
      assert.equal(bypassOutboundProxy(url.hostname, Number(url.port) || (/^(https|wss):/.test(url.protocol) ? 443 : 80), settings.bypass), direct, href);
      assert.equal(route(url.href, url.hostname), direct ? 'DIRECT' : 'HTTPS gateway.example:443', href);
    }
  }
  assert.equal(route('file:///movie.mp4', ''), 'DIRECT');
  assert.match(proxyPac({ ...settings, url: 'http://[::2]' }), /PROXY \[::2\]:80/);
  assert.match(proxyPac({ ...settings, mode: 'direct' }), /return "DIRECT"/);
  assert.throws(() => proxyPac(defaultOutboundProxy));
});

test('native realtime connections stay on the selected host transport including reconnects', async t => {
  const connections: WebSocket[] = [];
  const calls: string[] = [];
  setRealtimeSocketFactory(url => {
    const target = new EventTarget() as WebSocket;
    Object.assign(target, { readyState: 1, send(data: string) { calls.push(data); },
      close() { target.dispatchEvent(Object.assign(new Event('close'), { code: 1000 })); } });
    connections.push(target);
    calls.push(url);
    queueMicrotask(() => target.dispatchEvent(new Event('open')));
    return target;
  });
  const notices: string[] = [];
  const pool = createRealtimeSockets(notice => notices.push(notice.type));
  t.after(async () => { setRealtimeSocketFactory(); await pool.close(); });
  const slot = { slotId: 'owner', url: 'wss://server.example/live', messageTypeField: 'type',
    invalidationTypes: { update: 'catalog' as const }, adminTopics: ['activity'],
    adminFeeds: { activity: { event: 'changed', start: 'listen', stop: 'unlisten' } } };
  pool.replace([slot]);
  await new Promise(resolve => setImmediate(resolve));
  connections[0]!.dispatchEvent(new MessageEvent('message', { data: '{"type":"update"}' }));
  assert.deepEqual(notices, ['connected', 'catalog']);
  pool.reconnect(slot.slotId);
  await pool.settled();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(calls, [slot.url, 'listen', slot.url, 'listen']);
  assert.ok(pool.isConnected(slot.slotId));
});
