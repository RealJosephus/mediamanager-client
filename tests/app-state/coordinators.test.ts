import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  createMemoryChunkBackend, OfflineMediaCoordinator, SlotRealtimeCoordinator, StageCoordinator, WatchSyncEngine, type WatchSyncTransport,
} from '../../packages/app-state/src/index.ts';
import { createConnectionSlot } from '../../packages/host-core/src/index.ts';
import type { CrossSourceWatchEvent } from '../../packages/plugin-sdk/src/index.ts';
import { ClientMediaStore, initializeSchema, type SqlExecutor, type SqlRow, type SqlValue } from '../../packages/sqlite-engine/src/index.ts';

function nodeSqliteAdapter(db: DatabaseSync): SqlExecutor {
  return {
    exec(sql) { db.exec(sql); },
    query(sql, params: readonly SqlValue[] = []) { return db.prepare(sql).all(...params) as SqlRow[]; },
    run(sql, params: readonly SqlValue[] = []) { db.prepare(sql).run(...params); },
  };
}

test('StageCoordinator enforces strict mutual exclusion between libmpv, web-engine, and openxr stages', async () => {
  const transitions: string[] = [];
  const coordinator = new StageCoordinator({
    async onLeaveStage(prev, next) { transitions.push(`leave:${prev}->${next}`); },
    async onEnterStage(next, prev) { transitions.push(`enter:${prev}->${next}`); },
  });

  assert.equal(coordinator.current, 'idle');
  await coordinator.switchTo('native-mpv');
  await coordinator.switchTo('web-engine');
  await coordinator.switchTo('openxr');
  await coordinator.switchTo('idle');

  assert.deepEqual(transitions, [
    'enter:idle->native-mpv',
    'leave:native-mpv->web-engine',
    'enter:native-mpv->web-engine',
    'leave:web-engine->openxr',
    'enter:web-engine->openxr',
    'leave:openxr->idle',
  ]);
});

test('stage changes leave a failed target idle, retain a failed release and ignore a retired player closing late', async () => {
  const stages = new StageCoordinator();
  const log: string[] = [];
  const a = { kind: 'native-mpv' as const, enter: () => { log.push('open A'); }, leave: () => { log.push('stop A'); } };
  let blocked = true;
  const b = { kind: 'native-mpv' as const, enter: () => { log.push('open B'); }, leave: () => {
    if (blocked) throw Error('still closing');
    log.push('stop B');
  } };
  await Promise.all([stages.switchTo(a), stages.switchTo(b), stages.release(a)]);
  assert.equal(stages.active, b);
  assert.deepEqual(log, ['open A', 'stop A', 'open B']);
  await assert.rejects(stages.switchTo('openxr'), /still closing/);
  assert.equal(stages.active, b);
  blocked = false;
  await assert.rejects(stages.switchTo({ kind: 'openxr', enter() { throw Error('unavailable'); } }), /unavailable/);
  assert.equal(stages.current, 'idle');
  await stages.synchronize(a);
  await Promise.all([stages.release(a), stages.release(a)]);
  assert.deepEqual(log, ['open A', 'stop A', 'open B', 'stop B', 'stop A']);
});

test('WatchSyncEngine queues offline progress, sends zero cross-writes to stealth servers, and deduplicates hub editions', async t => {
  const raw = new DatabaseSync(':memory:');
  t.after(() => raw.close());
  const db = nodeSqliteAdapter(raw);
  const schema = await readFile(fileURLToPath(new URL('../../packages/sqlite-engine/schema/schema.sql', import.meta.url)), 'utf8');
  await initializeSchema(db, schema);
  const store = new ClientMediaStore(db, () => 10_000);

  const stealthSlotA = createConnectionSlot({
    slotId: 'stealth-a', pluginId: 'third-party-a', serverId: 'srv-a', serverName: 'Stealth A',
    deviceId: 'dev-1', userId: 'viewer-a', capabilities: ['playback', 'userState'],
  });
  const stealthSlotB = createConnectionSlot({
    slotId: 'stealth-b', pluginId: 'third-party-b', serverId: 'srv-b', serverName: 'Stealth B',
    deviceId: 'dev-1', userId: 'viewer-b', capabilities: ['playback', 'userState'],
  });
  const hubSlot = createConnectionSlot({
    slotId: 'hub-1', pluginId: 'sync-hub', serverId: 'srv-hub', serverName: 'Hub',
    deviceId: 'dev-1', userId: 'owner', capabilities: ['playback', 'userState', 'crossSourceSyncHub'],
  });
  const allSlots = [stealthSlotA, stealthSlotB, hubSlot];
  for (const slot of allSlots) await store.upsertConnectionSlot(slot);

  let online = false;
  const originReports: string[] = [];
  const hubEvents: { slotId: string; event: CrossSourceWatchEvent }[] = [];

  const transport: WatchSyncTransport = {
    async reportToOriginSlot(slot, rec) {
      if (!online) throw new Error('offline');
      originReports.push(`${slot.slotId}:${rec.itemId}:${rec.mediaSourceId}@${rec.positionSeconds}`);
    },
    async forwardCrossSourceEvents(target, events) {
      if (!online) throw new Error('offline');
      for (const event of events) hubEvents.push({ slotId: target.slotId, event });
      return { accepted: events.length };
    },
  };
  const engine = new WatchSyncEngine(store, transport);

  // Record while offline: persisted locally with synced=false, zero network success yet.
  const first = await engine.recordProgress({
    originSlot: stealthSlotA,
    itemId: 'item-1',
    mediaSourceId: 'theatrical-cut',
    domain: 'movie',
    providerIds: { tmdb: '603' },
    positionSeconds: 450,
    durationSeconds: 8160,
    played: false,
    updatedAt: 1000,
  }, allSlots);
  assert.equal(first.originSynced, false);
  assert.equal((await store.listUnsyncedWatchProgress()).length, 1);
  const queuedId = (await store.pendingWatchEvents(hubSlot.slotId))[0]?.eventId;
  assert.ok(queuedId);

  // Reconnect and flush: reports ONLY to origin stealthSlotA and forwards ONLY to hubSlot (never stealthSlotB!).
  online = true;
  const restored = new WatchSyncEngine(new ClientMediaStore(db), transport);
  assert.deepEqual(await restored.flushOfflineQueue(allSlots, new Map()), { replayedOriginCount: 1, replayedHubCount: 0 });
  const secondHub = createConnectionSlot({ ...hubSlot, slotId: 'hub-2', userId: 'other' });
  await store.upsertConnectionSlot(secondHub);
  const ambiguous = [...allSlots, secondHub];
  assert.equal((await restored.flushOfflineQueue(ambiguous)).replayedHubCount, 0);
  assert.equal((await restored.flushOfflineQueue(ambiguous, new Map([
    [hubSlot.slotId, [stealthSlotA.slotId]], [secondHub.slotId, [stealthSlotA.slotId]],
  ]))).replayedHubCount, 0);
  assert.deepEqual(await restored.recordFavorite({ originSlot: stealthSlotA, favorite: true, itemId: 'item-1',
    mediaSourceId: 'theatrical-cut', domain: 'movie', providerIds: { tmdb: '603' }, positionSeconds: 0,
    durationSeconds: 8160, played: false }, ambiguous), []);
  assert.deepEqual(await store.pendingWatchEvents(secondHub.slotId), []);
  assert.equal((await store.pendingWatchEvents(hubSlot.slotId)).length, 1);
  assert.equal(hubEvents.length, 0);
  const flushed = await restored.flushOfflineQueue(ambiguous, new Map([[hubSlot.slotId, [stealthSlotA.slotId]]]));
  assert.equal(flushed.replayedOriginCount, 0);
  assert.equal(flushed.replayedHubCount, 1);
  assert.deepEqual(originReports, ['stealth-a:item-1:theatrical-cut@450']);
  assert.equal(hubEvents.length, 1);
  assert.equal(hubEvents[0]?.slotId, 'hub-1');
  assert.equal(hubEvents[0]?.event.originProfileId, 'viewer-a');
  assert.equal(hubEvents[0]?.event.eventId, queuedId);
  assert.equal((await restored.flushOfflineQueue(allSlots)).replayedHubCount, 0);
  assert.equal((await store.listUnsyncedWatchProgress()).length, 0);

  // Director's cut keeps an independent editionKey so different cuts never clobber each other.
  await engine.recordProgress({
    originSlot: stealthSlotA,
    itemId: 'item-1',
    mediaSourceId: 'directors-cut',
    domain: 'movie',
    providerIds: { tmdb: '603' },
    positionSeconds: 120,
    durationSeconds: 9400,
    played: false,
    updatedAt: 2000,
  }, allSlots);
  assert.equal(hubEvents.length, 2);
  assert.notEqual(hubEvents[0]?.event.editionKey, hubEvents[1]?.event.editionKey);
  assert.equal(hubEvents.some(e => e.slotId === 'stealth-b'), false);

  // A low-resolution clock can assign all these positions the same timestamp.
  // Descending nonces must not push the final report ahead of the pause.
  let nonce = 100;
  const tied = new WatchSyncEngine(store, transport, () => 3000, () => String(--nonce));
  const progress = { originSlot: stealthSlotA, itemId: 'item-2', mediaSourceId: 'stream', domain: 'movie' as const,
    providerIds: { tmdb: '701' }, durationSeconds: 100, played: false, updatedAt: 3000 };
  await tied.recordProgress({ ...progress, positionSeconds: 3, originSynced: true }, allSlots, { defer: true });
  const otherStore = new ClientMediaStore(db);
  const other = new WatchSyncEngine(otherStore, transport, () => 3000, () => String(--nonce));
  const queue = async (engine: WatchSyncEngine, persistence: ClientMediaStore, second: number) => {
    const revision = await persistence.upsertWatchProgress({ slotId: stealthSlotA.slotId,
      itemId: progress.itemId, mediaSourceId: progress.mediaSourceId, updatedAt: progress.updatedAt,
      durationSeconds: 100, positionSeconds: second, played: second === 100, synced: false });
    assert.ok(revision);
    await engine.queueSavedPlayback({ ...progress, positionSeconds: second, played: second === 100, revision }, hubSlot);
  };
  for (let second = 4; second < 16; second++) {
    if (second % 2) await queue(tied, store, second);
    else await queue(other, otherStore, second);
  }
  const reopened = new ClientMediaStore(db);
  await queue(new WatchSyncEngine(reopened, transport, () => 3000, () => '0'), reopened, 100);
  const pending = await store.pendingWatchEvents(hubSlot.slotId);
  assert.deepEqual(pending.map(row => row.positionSeconds), [...Array.from({ length: 13 }, (_, i) => i + 3), 100]);
  assert.ok(pending.every(row => row.updatedAt === 3000));
  const replay = new WatchSyncEngine(new ClientMediaStore(db), transport);
  assert.equal((await replay.flushOfflineQueue(allSlots)).replayedHubCount, pending.length);
  assert.deepEqual(hubEvents.slice(2).map(row => row.event.eventId), pending.map(row => row.eventId));
  assert.equal(hubEvents.at(-1)?.event.played, true);
});

test('SlotRealtimeCoordinator multiplexes multiple consumers onto one WebSocket and flags SyncPlay rejoin on reconnect', () => {
  let openedCount = 0;
  let closedCount = 0;
  const coordinator = new SlotRealtimeCoordinator(() => {
    openedCount++;
    return {
      onMessage() {},
      onClose() {},
      close() { closedCount++; },
    };
  });

  const events: string[] = [];
  coordinator.subscribe(event => {
    if (event.type === 'reconnected') events.push(`reconnected:${event.slotId}:rejoin=${event.syncPlayRejoinRequired}`);
  });

  const releaseTab1 = coordinator.acquireSlot('slot-1', 'wss://media.example/socket');
  const releaseTab2 = coordinator.acquireSlot('slot-1', 'wss://media.example/socket');
  assert.equal(openedCount, 1);
  assert.equal(coordinator.activeSocketCount(), 1);

  coordinator.setSyncPlayActive('slot-1', true);
  coordinator.reconnectSlot('slot-1');
  assert.deepEqual(events, ['reconnected:slot-1:rejoin=true']);

  releaseTab1();
  assert.equal(coordinator.activeSocketCount(), 1);
  releaseTab2();
  assert.equal(coordinator.activeSocketCount(), 0);
  assert.equal(closedCount, 2);
});

test('OfflineMediaCoordinator stores chunked streams and serves arbitrary cross-chunk byte ranges', async () => {
  const offline = new OfflineMediaCoordinator(createMemoryChunkBackend(), 8);
  const payload = new Uint8Array(25);
  for (let i = 0; i < payload.length; i++) payload[i] = i + 1;

  async function* chunks() {
    yield payload.subarray(0, 5);
    yield payload.subarray(5, 19);
    yield payload.subarray(19, 25);
  }

  const stored = await offline.storeStream({
    mediaKey: 'slot-1:item-9',
    slotId: 'slot-1',
    itemId: 'item-9',
    title: 'Sample Episode',
    contentType: 'video/webm',
    totalBytes: payload.byteLength,
  }, chunks());

  assert.equal(stored.totalChunks, 4);
  assert.equal(stored.completedChunks, 4);

  const slice = await offline.readRange('slot-1:item-9', 6, 18);
  assert.deepEqual([...slice], [...payload.subarray(6, 19)]);

  await offline.removeDownload('slot-1:item-9');
  assert.deepEqual(offline.listDownloads(), []);
});
