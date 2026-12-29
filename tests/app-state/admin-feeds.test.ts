import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createRequire } from 'node:module';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import type { RealtimeSlot } from '../../packages/app-state/src/library.ts';
import { createRealtimeSockets, mergeRealtimeSlots, openSharedSockets, type LibraryRealtimeNotice } from '../../packages/app-state/src/realtime-sockets.ts';

const feeds = {
  devices: { start: 'listen', stop: 'unlisten', event: 'changed' },
  log: { start: 'watch', stop: 'unwatch', event: 'record' },
};

function slot(url: string, ...adminTopics: string[]): RealtimeSlot {
  return { slotId: 'owner', url, messageTypeField: 'type', invalidationTypes: { update: 'catalog' },
    adminTopics, adminFeeds: feeds };
}

async function until(predicate: () => boolean) {
  const deadline = Date.now() + 4000;
  while (!predicate() && Date.now() < deadline) await delay(10);
  assert.ok(predicate());
}

test('recording and playback setting changes discard private payloads and follow the current source declaration', async t => {
  const { WebSocketServer } = createRequire(import.meta.url)('ws');
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  const notices: LibraryRealtimeNotice[] = [];
  const sockets = createRealtimeSockets(event => notices.push(event));
  t.after(async () => { await sockets.close(); server.close(); });
  await once(server, 'listening');
  const current = slot('ws://127.0.0.1:' + server.address().port);
  const connection = once(server, 'connection');
  sockets.replace([{ ...current, invalidationTypes: { schedule: 'recordings-changed', delivery: 'playback-settings' } }]);
  const [peer] = await connection;
  peer.send(JSON.stringify({ type: 'schedule', data: { id: 'private' } }));
  peer.send(JSON.stringify({ type: 'delivery', data: { address: 'private' } }));
  await until(() => notices.some(event => event.type === 'playback-settings'));
  sockets.replace([current]);
  peer.send(JSON.stringify({ type: 'schedule' }));
  peer.send(JSON.stringify({ type: 'delivery' }));
  peer.send(JSON.stringify({ type: 'update' }));
  await until(() => notices.some(event => event.type === 'catalog'));
  assert.deepEqual(notices, ['connected', 'recordings-changed', 'playback-settings', 'catalog'].map(type => ({ type, slotId: 'owner' })));
});

test('only a declared remote close requests a private account review', { timeout: 15000 }, async t => {
  const { WebSocketServer } = createRequire(import.meta.url)('ws');
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  const notices: LibraryRealtimeNotice[] = [];
  const sockets = createRealtimeSockets(event => notices.push(event));
  t.after(async () => { await sockets.close(); server.close(); });
  await once(server, 'listening');
  const current = slot('ws://127.0.0.1:' + server.address().port);
  for (const [code, review] of [[1000, false], [1008, true], [1008, false]] as const) {
    notices.length = 0;
    const connection = once(server, 'connection');
    sockets.replace([current]);
    const [peer] = await connection;
    await until(() => sockets.isConnected(current.slotId));
    if (review || code === 1000) sockets.replace([{ ...current, accessReviewCloseCodes: [1008] }]);
    peer.close(code, 'private account state');
    await until(() => !sockets.isConnected(current.slotId));
    await sockets.close();
    assert.deepEqual(notices, ['connected', ...review ? ['configuration-changed'] : [], 'disconnected']
      .map(type => ({ type, slotId: current.slotId })));
  }
});

test('one private review clock follows the active subscription and survives an unexpected disconnect', async t => {
  const { WebSocketServer } = createRequire(import.meta.url)('ws');
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  const notices: LibraryRealtimeNotice[] = [];
  const sockets = createRealtimeSockets(event => notices.push(event));
  t.after(async () => { await sockets.close(); server.close(); });
  await once(server, 'listening');
  const current = slot('ws://127.0.0.1:' + server.address().port);
  const connection = once(server, 'connection');
  sockets.replace([current]);
  const [peer] = await connection;
  await until(() => sockets.isConnected(current.slotId));
  t.mock.timers.enable({ apis: ['setInterval'] });
  const reviews = () => notices.filter(event => event.type === 'access-review');
  for (const ms of [1, NaN, 30_000.1, 86_400_001]) {
    sockets.replace([{ ...current, accessReviewIntervalMs: ms }]);
    t.mock.timers.tick(100_000);
  }
  const subscribed = { ...current, accessReviewIntervalMs: 30_000 };
  sockets.replace([subscribed, subscribed]);
  t.mock.timers.tick(29_999);
  sockets.replace([{ ...subscribed }]);
  assert.equal(reviews().length, 0);
  t.mock.timers.tick(1);
  assert.deepEqual(reviews(), [{ type: 'access-review', slotId: current.slotId }]);
  sockets.replace([current]);
  t.mock.timers.tick(60_000);
  assert.equal(reviews().length, 1);
  sockets.replace([{ ...subscribed, accessReviewIntervalMs: 45_000 }]);
  peer.close();
  await until(() => !sockets.isConnected(current.slotId));
  t.mock.timers.tick(45_000);
  assert.equal(reviews().length, 2);
  await sockets.close();
  t.mock.timers.tick(90_000);
  assert.equal(reviews().length, 2);
});

test('only windows with the same account and endpoint share feed interests', () => {
  const first = slot('wss://server/one', 'devices');
  const latest = slot(first.url, 'devices', 'log');
  const other = { ...latest, slotId: 'other', adminTopics: ['log'] };
  const same = mergeRealtimeSlots([first, other, latest]);
  assert.deepEqual(same.get(first.slotId)?.adminTopics, ['devices', 'log']);
  assert.equal(same.get(other.slotId), other);
  const replacement = slot('wss://server/two', 'log');
  assert.equal(mergeRealtimeSlots([first, replacement]).get(first.slotId), replacement);
  assert.equal(mergeRealtimeSlots([first, { ...latest, adminFeeds: undefined }]).get(first.slotId)?.adminFeeds, undefined);
});

test('administration feeds subscribe once, restore after reconnect and stop on revocation', { timeout: 15000 }, async t => {
  const { WebSocketServer } = createRequire(import.meta.url)('ws');
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  const received: string[] = [], notices: LibraryRealtimeNotice[] = [];
  const sockets = createRealtimeSockets(event => notices.push(event));
  t.after(async () => { await sockets.close(); server.close(); });
  await once(server, 'listening');
  const url = 'ws://127.0.0.1:' + server.address().port;
  const first = slot(url, 'devices', 'devices', 'unknown', '__proto__');
  const second = slot(url, 'log', 'devices');
  let connections = 0;
  server.on('connection', (ws: WebSocket) => {
    ++connections;
    ws.addEventListener('message', ({ data }) => received.push(String(data)));
  });
  const connected = once(server, 'connection');
  sockets.replace([first, second]);
  const [peer] = await connected;
  await until(() => received.length >= 2);
  sockets.replace([first, second]);
  sockets.replace([first]);
  await until(() => received.includes('unwatch'));
  assert.deepEqual(received, ['listen', 'watch', 'unwatch']);
  peer.send(JSON.stringify({ type: 'record', data: 'no longer admitted' }));
  peer.send(JSON.stringify({ type: 'changed', data: { name: 'private account' } }));
  await until(() => notices.some(event => event.type === 'admin-update'));
  assert.deepEqual(notices.filter(event => event.type === 'admin-update'),
    [{ slotId: 'owner', type: 'admin-update', topic: 'devices' }]);
  const next = once(server, 'connection');
  sockets.reconnect(first.slotId);
  const [restored] = await next;
  await until(() => received.length >= 4);
  sockets.replace([{ ...first, adminFeeds: undefined }]);
  await until(() => received.includes('unlisten'));
  assert.deepEqual(received, ['listen', 'watch', 'unwatch', 'listen', 'unlisten']);
  restored.send(JSON.stringify({ type: 'changed', data: 'revoked' }));
  restored.send(JSON.stringify({ type: 'update' }));
  await until(() => notices.some(event => event.type === 'catalog'));
  assert.equal(notices.filter(event => event.type === 'admin-update').length, 1);
  assert.equal(connections, 2);
});

test('distinct administration topics share one subscription while routing unsolicited events privately', { timeout: 15000 }, async t => {
  const { WebSocketServer } = createRequire(import.meta.url)('ws');
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  const frames: string[] = [], updates: LibraryRealtimeNotice[] = [];
  const sockets = createRealtimeSockets(event => updates.push(event));
  t.after(async () => { await sockets.close(); server.close(); });
  await once(server, 'listening');
  const url = 'ws://127.0.0.1:' + server.address().port;
  const adminFeeds = { ...feeds,
    inventory: { ...feeds.log, additionalEvents: ['created', 'removed'] },
    progress: { event: 'scanning' },
    invalid: { ...feeds.devices, additionalEvents: Array<string>(16).fill('created') },
    empty: { ...feeds.devices, additionalEvents: [''] },
  };
  const first = { ...slot(url, 'log', 'empty', 'invalid', 'progress'), adminFeeds };
  const second = { ...slot(url, 'inventory'), adminFeeds };
  server.on('connection', (ws: WebSocket) => ws.addEventListener('message', ({ data }) => frames.push(String(data))));
  const connected = once(server, 'connection');
  sockets.replace([first, second]);
  const [peer] = await connected;
  await until(() => frames.includes('watch'));
  const send = (type: string) => peer.send(JSON.stringify({ type, private: 'do not relay' }));
  send('record');
  send('created');
  send('scanning');
  const notices = () => updates.filter(update => update.type === 'admin-update');
  await until(() => notices().length >= 4);
  sockets.replace([second]);
  send('scanning');
  send('record');
  send('removed');
  await until(() => notices().length >= 6);
  sockets.replace([first]);
  send('created');
  send('record');
  await until(() => notices().length >= 7);
  sockets.replace([slot(url)]);
  await until(() => frames.includes('unwatch'));
  assert.deepEqual(frames, ['watch', 'unwatch']);
  assert.deepEqual(notices(), ['log', 'inventory', 'inventory', 'progress', 'inventory', 'inventory', 'log'].map(topic =>
    ({ slotId: 'owner', type: 'admin-update', topic })));
});

test('native catalog, admin and remote playback reuse one authorized connection through screen changes', { timeout: 15000 }, async t => {
  const { WebSocketServer } = createRequire(import.meta.url)('ws');
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await once(server, 'listening');
  const initial = { ...slot('ws://127.0.0.1:' + server.address().port), deviceMessageTypes: ['command'] };
  let allowed: RealtimeSlot[] = [initial];
  const authority = { realtimeSlots: () => allowed };
  const catalog: LibraryRealtimeNotice[] = [], updates: LibraryRealtimeNotice[] = [], transport: LibraryRealtimeNotice[] = [];
  const messages: unknown[] = [];
  const home = openSharedSockets(authority, event => catalog.push(event));
  const admin = openSharedSockets(authority, event => updates.push(event));
  const receiver = openSharedSockets(authority, event => transport.push(event), (_, value) => messages.push(value));
  t.after(async () => { await Promise.all([home.close(), admin.close(), receiver.close()]); server.close(); });
  let count = 0;
  server.on('connection', () => ++count);
  const connected = once(server, 'connection');
  home.replace(allowed);
  const [peer] = await connected;
  await until(() => home.isConnected('owner'));
  const starts = once(peer, 'message');
  admin.replace([{ ...initial, adminTopics: ['devices'] }]);
  assert.equal(String((await starts)[0]), 'listen');
  receiver.replace(allowed);
  receiver.replace(allowed);
  assert.equal(admin.isConnected('owner'), true);
  assert.deepEqual(transport, [{ type: 'connected', slotId: 'owner' }]);
  peer.send(JSON.stringify({ type: 'changed', data: 'private' }));
  peer.send(JSON.stringify({ type: 'command', data: 1 }));
  await until(() => messages.length === 1);
  assert.deepEqual(updates.at(-1), { type: 'admin-update', slotId: 'owner', topic: 'devices' });
  assert.equal(catalog.length, 1);
  const stopped = once(peer, 'message');
  await admin.close();
  assert.equal(String((await stopped)[0]), 'unlisten');
  allowed = [{ ...initial, deviceMessageTypes: undefined }];
  home.replace(allowed);
  assert.equal(receiver.isConnected('owner'), false);
  assert.deepEqual(transport.at(-1), { type: 'disconnected', slotId: 'owner', detaching: true });
  peer.send(JSON.stringify({ type: 'command', data: 2 }));
  peer.send(JSON.stringify({ type: 'update' }));
  await until(() => catalog.at(-1)?.type === 'catalog');
  assert.deepEqual(messages, [{ type: 'command', data: 1 }]);
  const ended = once(peer, 'close');
  allowed = [];
  home.replace([]);
  admin.replace([{ ...initial, adminTopics: ['devices'] }]);
  await ended;
  assert.equal(count, 1);
  assert.equal(admin.isConnected('owner'), false);
});
