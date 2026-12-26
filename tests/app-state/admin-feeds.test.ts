import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createRequire } from 'node:module';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import type { RealtimeSlot } from '../../packages/app-state/src/library.ts';
import { createRealtimeSockets, mergeRealtimeSlots, type LibraryRealtimeNotice } from '../../packages/app-state/src/realtime-sockets.ts';

const feeds = {
  devices: { start: 'listen', stop: 'unlisten', event: 'changed' },
  log: { start: 'watch', stop: 'unwatch', event: 'record' },
};

function slot(url: string, ...adminTopics: string[]): RealtimeSlot {
  return { slotId: 'owner', url, messageTypeField: 'type', invalidationTypes: { update: 'catalog' },
    adminTopics, adminFeeds: feeds };
}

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
  async function until(predicate: () => boolean) {
    const deadline = Date.now() + 4000;
    while (!predicate() && Date.now() < deadline) await delay(10);
    assert.ok(predicate(), JSON.stringify({ received, notices }));
  }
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
