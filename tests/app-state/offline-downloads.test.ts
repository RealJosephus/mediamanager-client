import assert from 'node:assert/strict';
import { appendFile, readFile, readdir, rm } from 'node:fs/promises';
import { deviceFiles } from './device-files.ts';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { type TestContext } from 'node:test';
import { OfflineDownloads, type DownloadItem } from '../../apps/web/src/offline-media.ts';
import { DeviceMediaStore, deviceDownloads } from '../../packages/app-state/src/device-downloads.ts';
import { downloadableEdition, downloadRepairs, downloadSequence, followsDownload, missingDownloads, planDownloads, saveEdition } from '../../packages/app-state/src/offline-editions.ts';
import { videoPlan, type VideoClient } from '../../packages/app-state/src/video.ts';
import { nativeDownloads, type NativeTransferCommand } from '../../apps/web/src/native-downloads.ts';
import { supportsSyncFiles, type OfflineFiles } from '../../apps/web/src/offline-files.ts';
import { openDownloadBody, writeDownloadBody } from '../../packages/host-core/src/offline-transfer.ts';
import { createLibraryHub } from '../../packages/app-state/src/library.ts';
import { createConnectionSlot } from '../../packages/host-core/src/index.ts';
import { ClientMediaStore, type SqlExecutor, type SqlRow } from '../../packages/sqlite-engine/src/index.ts';
import type { CrossSourceWatchEvent, SourceDownloadRequest, SourcePlugin } from '../../packages/plugin-sdk/src/index.ts';

const item: DownloadItem = { slotId: 'alice', itemId: 'movie', versionId: 'cut', title: 'A movie', edition: 'A cut',
  extension: 'mp4', duration: 100, position: 0, type: 'movie', chapters: [] };
const full = (body: string, etag = '"first"') => new Response(body, {
  headers: { ETag: etag, 'Content-Type': 'video/mp4', 'Content-Length': String(body.length) },
});

async function revision(store: Pick<OfflineDownloads, 'list'>) {
  const row = (await store.list(item.slotId)).find(({ item: saved }) =>
    saved.itemId === item.itemId && saved.versionId === item.versionId);
  assert.ok(row);
  return row.revision;
}

test('probe the worker file operation before selecting OPFS, without swallowing storage errors', async () => {
  const opened = new Set<string>();
  const files = new Set<string>();
  let failure: string | undefined;
  const root = {
    async getFileHandle(name: string, options: { create: boolean }) {
      assert.match(name, /^\.mm-probe-/);
      assert.ok(options.create && !files.has(name));
      files.add(name);
      return { async createSyncAccessHandle() {
        if (failure) throw new DOMException('Unavailable', failure);
        opened.add(name);
        return { close() { opened.delete(name); } };
      } };
    },
    async removeEntry(name: string) {
      assert.ok(!opened.has(name));
      assert.ok(files.delete(name));
    },
  } as unknown as FileSystemDirectoryHandle;
  assert.deepEqual(await Promise.all([supportsSyncFiles(root), supportsSyncFiles(root)]), [true, true]);
  failure = 'NotSupportedError';
  assert.equal(await supportsSyncFiles(root), false);
  failure = 'QuotaExceededError';
  await assert.rejects(supportsSyncFiles(root), { name: failure });
  assert.equal(files.size, 0);
});

async function waitForBytes(downloads: OfflineDownloads, bytes: number) {
  const deadline = Date.now() + 3000;
  while (!(await downloads.list('alice')).some(entry => entry.bytes === bytes)) {
    if (Date.now() >= deadline) assert.fail('The transfer did not checkpoint ' + bytes + ' bytes.');
    await new Promise(resolve => setTimeout(resolve, 5));
  }
}

async function fixture(t: TestContext) {
  const sqlite = new DatabaseSync(':memory:');
  t.after(() => sqlite.close());
  sqlite.exec(await readFile(new URL('../../packages/sqlite-engine/schema/schema.sql', import.meta.url), 'utf8'));
  const db: SqlExecutor = { exec: sql => sqlite.exec(sql),
    run(sql, params = []) { sqlite.prepare(sql).run(...params); },
    query: (sql, params = []) => sqlite.prepare(sql).all(...params) as SqlRow[] };
  const store = new ClientMediaStore(db);
  for (const id of ['alice', 'bob']) await store.upsertConnectionSlot(createConnectionSlot({ slotId: id, pluginId: 'fixture',
    serverId: 'same-server', serverName: 'Server', userId: id, deviceId: 'device', capabilities: ['playback', 'offlineDownload'] }));
  const chunks = new Map<string, File>();
  const files: OfflineFiles = {
    async slots() { return [...new Set([...chunks.keys()].map(path => path.split('/')[0]!))]; },
    async write(slot, file, index, data) { chunks.set([slot, file, index].join('/'), new File([data.slice()], 'chunk')); },
    async parts(slot, file, count, bytes) {
      const parts = Array.from({ length: count }, (_, index) => {
        const part = chunks.get([slot, file, index].join('/'));
        if (!part) throw new Error('missing');
        return part;
      });
      if (parts.reduce((sum, part) => sum + part.size, 0) !== bytes) throw new Error('missing');
      return parts;
    },
    async remove(slot, file) {
      const prefix = file ? slot + '/' + file + '/' : slot + '/';
      for (const key of chunks.keys()) if (key.startsWith(prefix)) chunks.delete(key);
    },
  };
  const channel = crypto.randomUUID();
  function worker(preparePlayback?: (file: File, signal: AbortSignal) => Promise<void>) {
    const downloads = new OfflineDownloads(db, files, store, navigator.locks, new BroadcastChannel(channel), preparePlayback);
    t.after(() => downloads.close());
    return downloads;
  }
  return { db, files, chunks, store, worker };
}

test('TV reopens private originals, repairs interrupted disk writes and retains only connected accounts', { timeout: 10000 }, async t => {
  const { db } = await fixture(t);
  const { root, files, writes } = await deviceFiles(t);
  const create = () => new DeviceMediaStore(db, files, () => crypto.randomUUID().replaceAll('-', ''));
  const first = create();
  const prefix = full('abc');
  prefix.headers.set('Content-Length', '6');
  await first.downloads.start(item, async () => prefix, item);
  assert.equal((await first.downloads.list('alice'))[0]?.bytes, 3);
  const bob = { ...item, slotId: 'bob' };
  await first.downloads.start(bob, async () => full('other'), bob);
  await first.downloads.close();

  const next = create();
  const changed: string[] = [];
  const unsubscribe = next.changes.subscribe(slot => changed.push(slot));
  const pending = Promise.withResolvers<void>();
  const interrupted = next.downloads.start(item, async ({ signal }) => {
    pending.resolve();
    return new Promise<Response>((_, reject) => signal.addEventListener('abort', () => reject(signal.reason)));
  }, await revision(next.downloads));
  await pending.promise;
  const inspect = files.fileSize!;
  files.fileSize = async () => { throw Error('temporarily locked'); };
  await next.downloads.verify('alice', () => true);
  assert.equal((await next.downloads.list('alice'))[0]?.state, 'downloading');
  await next.downloads.pauseAccount('alice');
  await interrupted;
  await assert.rejects(next.downloads.verify('alice', () => true), /temporarily locked/);
  files.fileSize = inspect;
  assert.equal((await next.downloads.list('alice'))[0]?.state, 'paused');
  const slot = join(root, 'alice');
  const partial = join(slot, (await readdir(slot))[0]!);
  await appendFile(partial, 'uncommitted');
  await next.downloads.verify('alice', () => true);
  assert.equal((await next.downloads.list('alice'))[0]?.bytes, 3);
  assert.equal(await readFile(partial, 'utf8'), 'abcuncommitted');
  await next.downloads.start(item, async ({ resume }) => {
    assert.deepEqual(resume, { offset: 3, validator: '"first"' });
    assert.equal(await readFile(partial, 'utf8'), 'abc');
    return ranged('def', 3, 5, 6);
  }, await revision(next.downloads));
  assert.deepEqual(writes, [0, 0, 3]);
  const { file } = await next.downloads.open(item);
  assert.equal(await readFile(file, 'utf8'), 'abcdef');
  for (const corrupt of [() => appendFile(file, 'surplus'), () => rm(file)]) {
    await corrupt();
    await assert.rejects(next.downloads.open(item), /missing/);
    assert.equal((await next.downloads.list('alice'))[0]?.error, 'missing');
    await next.downloads.start(item, async ({ resume }) => {
      assert.equal(resume, undefined);
      return full('healed');
    }, await revision(next.downloads));
    assert.equal(await readFile((await next.downloads.open(item)).file, 'utf8'), 'healed');
  }
  unsubscribe();
  assert.deepEqual([...new Set(changed)], ['alice']);

  const offline: SourcePlugin = {
    manifest: { id: 'fixture', name: 'Test', version: '1.0.0', slot: 'source', entry: 'source.mjs',
      sourceCapabilities: ['playback', 'offlineDownload'] },
    async connect() { throw Error('No sign-in'); },
    async restore() { throw Error('No network'); },
  };
  const hub = createLibraryHub([offline], '1', { mediaStore: next });
  t.after(() => hub.close());
  await hub.restorePersistedState();
  const tv = deviceDownloads(hub, next);
  const opened = (await tv.open(item)).item;
  await Promise.all([tv.position(opened, 20, 100, false), tv.position(opened, 42, 100, false)]);
  assert.equal((await tv.open(item)).item.position, 42);
  const [before] = await tv.list('alice');
  assert.ok(before && before.state === 'ready');
  await rm((await tv.open(item)).file);
  const [evicted] = await tv.list('alice');
  assert.ok(evicted && evicted.state === 'failed');
  assert.equal(evicted.error, 'missing');
  assert.equal(evicted.bytes, 0);
  await assert.rejects(tv.remove(item, before.revision), /download-changed/);
  await next.downloads.start(item, async ({ resume }) => {
    assert.equal(resume, undefined);
    return full('healed');
  }, await revision(next.downloads));
  assert.equal((await tv.list('alice'))[0]?.state, 'ready');
  await assert.rejects(tv.position(opened, 89, 100, false), /download-changed/);
  assert.equal((await tv.open(item)).item.position, 42);
  await next.deleteConnectionSlot('alice');
  await assert.rejects(tv.open(item), /forbidden/);
  assert.deepEqual(await readdir(root), ['bob']);
  const saved = await tv.open(bob);
  assert.equal(await readFile(saved.file, 'utf8'), 'other');
  assert.equal(saved.item.position, 0);
  await tv.remove(bob, (await tv.list('bob'))[0]!.revision);
  assert.deepEqual(await readdir(join(root, 'bob')), []);
});

test('a disconnected download queues only its saved edition for the chosen watch account and checks both grants on replay', async t => {
  const { store, worker } = await fixture(t);
  const downloads = worker();
  const { main } = sampleEdition();
  const selected = downloadableEdition({ ...main, providerIds: { tmdb: ' 221 ', imdb: 'TT001', ...{ local: 'private' } } })!;
  const { partCount: _count, ...original } = selected;
  assert.deepEqual(original.providerIds, { tmdb: '221', imdb: 'tt001' });
  await downloads.start(original, async () => full('original'), original);
  const received: { user: string; event: CrossSourceWatchEvent }[] = [];
  let online = false;
  for (const id of ['alice', 'bob', 'selected', 'other']) {
    if (id !== 'alice' && id !== 'bob') await store.upsertConnectionSlot(createConnectionSlot({
      slotId: id, pluginId: 'history', serverId: 'recipient', serverName: 'Destination', userId: id,
      deviceId: 'device-' + id, capabilities: ['playback', 'crossSourceSyncHub'],
    }));
    await store.scopedPluginStorage(id === 'alice' || id === 'bob' ? 'fixture' : 'history', id).set('user', id);
  }
  const origin: SourcePlugin = {
    manifest: { id: 'fixture', name: 'Source', version: '1.0.0', slot: 'source', entry: 'source.mjs',
      sourceCapabilities: ['playback', 'offlineDownload'] },
    async connect() { throw Error('Unexpected sign-in'); },
    async restore({ storage }) {
      if (!online) throw Error('offline');
      const userId = await storage.get('user');
      assert.ok(userId);
      return { userId, serverId: 'same-server', serverName: 'Server', accountKind: 'user', playable: true,
        async openDownload() { throw Error('No transfer during replay'); }, async signOut() {} };
    },
  };
  const target: SourcePlugin = {
    manifest: { id: 'history', name: 'History', version: '1.0.0', slot: 'source', entry: 'source.mjs',
      sourceCapabilities: ['playback', 'crossSourceSyncHub'] },
    async connect() { throw Error('Unexpected sign-in'); },
    async restore({ storage }) {
      const user = await storage.get('user');
      assert.ok(user);
      return { userId: user, serverId: 'recipient', serverName: 'Destination', accountKind: 'user', playable: true,
        async listCrossSourceWatchStates() { return { entries: [], next: null }; },
        async ingestCrossSourceWatchEvents(events) {
          for (const event of events) received.push({ user, event });
          return { accepted: events.length };
        }, async signOut() {} };
    },
  };
  const hub = createLibraryHub([origin, target], '1', { mediaStore: store });
  t.after(() => hub.close());
  await hub.restorePersistedState();
  const forged = { ...(await downloads.open(original)).item, mediaSourceId: 'forged' };
  const save = (time: number, forward: boolean) => hub.saveOfflinePosition(Promise.resolve(), 'alice',
    () => downloads.savePosition(forged, time, 100, time === 100), forward);
  await save(10, true);
  assert.deepEqual(await store.pendingWatchEvents('selected'), []);
  await store.setWatchSyncDestination('alice', 'selected');
  await save(15, false);
  assert.deepEqual(await store.pendingWatchEvents('selected'), []);
  await save(45, true);
  await save(100, true);
  await hub.flushWatchQueue();
  const queued = await store.pendingWatchEvents('selected');
  assert.deepEqual(queued.map(event => event.positionSeconds).sort((a, b) => a - b), [45, 100]);
  assert.ok(queued.every(event => event.originServerId === 'same-server' && event.originProfileId === 'alice'
    && event.originItemId === 'first' && event.editionKey === 'first-stream' && event.providerIds.tmdb === '221'
    && event.played === (event.positionSeconds === 100)));
  assert.deepEqual(await store.pendingWatchEvents('other'), []);
  assert.equal(received.length, 0);
  await store.setWatchSyncDestination('alice', null);
  online = true;
  await hub.restorePersistedState();
  await hub.flushWatchQueue();
  assert.equal(received.length, 0);
  await hub.setWatchSyncDestination('alice', 'selected');
  await hub.flushWatchQueue();
  assert.deepEqual(received.map(({ user, event }) => [user, event.eventId]), queued.map(event => ['selected', event.eventId]));
  assert.deepEqual(await store.pendingWatchEvents('selected'), []);
  assert.equal((await store.getWatchProgress('alice', 'first', 'first-stream'))?.synced, false);
});

function sampleEdition() {
  const movie = (id: string, count = 1) => ({
    id, type: 'movie' as const, title: 'Film', slotId: 'alice', overview: 'Private metadata', duration: 100, position: 0,
    versionId: id + '-stream', versionItemId: id + '-record', chapters: [], posterUrl: 'https://private.example/art?token=secret',
    versions: [{ id: id + '-stream', downloadId: id + '-file', name: 'Festival', duration: 100, position: 4,
      partCount: count, downloadable: true, chapters: [] }],
  });
  const main = movie('first', 3);
  const card = (id: string) => ({ id, versionId: id + '-stream', title: id, kind: 'video' as const,
    playable: true, duration: 100, position: 0, overview: '' });
  const client: VideoClient = {
    async videoExtras(slot, id, type, start = 0) {
      assert.deepEqual([slot, id, type], ['alice', 'first-record', 'parts']);
      return { entries: [card(start === 0 ? 'second' : 'third')], start, total: 2, next: start === 0 ? 1 : null };
    },
    async details(id, stream, slot) {
      assert.deepEqual([stream, slot], [id + '-stream', 'alice']);
      return id === 'first' ? main : movie(id);
    },
  };
  const selection = downloadableEdition(main)!;
  return { client, selection, main, movie, card };
}

test('manual marks replace only acknowledged resume points in the current login, episode family and time window', async t => {
  const { store, worker } = await fixture(t);
  const { movie } = sampleEdition();
  const downloads = worker();
  const episode = { ...movie('first'), type: 'episode' as const, seriesId: 'show', seasonId: 's1' };
  const original = downloadableEdition(episode)!;
  const alternate = { ...original, versionId: 'other-file', mediaSourceId: 'other-stream' };
  const otherSeason = { ...original, itemId: 'second', seasonId: 's2' };
  const otherAccount = { ...original, slotId: 'bob' };
  for (const file of [original, alternate, otherSeason, otherAccount]) {
    await downloads.start(file, async () => full('original'), file);
  }
  const position = async (file: DownloadItem) => (await downloads.open(file)).item.position;
  await downloads.savePosition((await downloads.open(original)).item, 29, 100, false);
  const historical = { slotId: 'alice', itemId: 'removed', mediaSourceId: 'stream', seriesId: 'show', seasonId: 's1',
    positionSeconds: 14, durationSeconds: 100, played: false, synced: false, updatedAt: 1 };
  const originalRevision = await store.upsertWatchProgress(historical);
  const removed = () => store.getWatchProgress('alice', 'removed', 'stream');
  for (const id of ['alice', 'bob']) await store.scopedPluginStorage('fixture', id).set('user', id);
  let accept = false;
  const plugin: SourcePlugin = {
    manifest: { id: 'fixture', name: 'Source', version: '1.0.0', slot: 'source', entry: 'source.mjs',
      sourceCapabilities: ['playback', 'offlineDownload'] },
    async connect() { throw Error('Unexpected sign-in'); },
    async restore({ storage }) {
      const userId = await storage.get('user');
      assert.ok(userId);
      return { userId, serverId: 'same-server', serverName: 'Server', accountKind: 'user', playable: true,
        async openDownload() { throw Error('No transfer during a mark'); },
        async setPlayed(id, played) {
          assert.equal(userId, 'alice');
          if (!accept) throw Error('refused');
          if (id === 'show') await store.upsertWatchProgress({ ...historical, positionSeconds: 57, updatedAt: (await removed())!.updatedAt });
          episode.versions[0]!.position = 0;
          assert.equal(played, id === 's1');
        },
        async details() { return episode; }, async signOut() {} };
    },
  };
  const hub = createLibraryHub([plugin], '1', { mediaStore: store });
  t.after(() => hub.close());
  await hub.restorePersistedState();
  const online = () => hub.details('first', undefined, 'alice');
  await assert.rejects(hub.setPlayed('alice', 's1', true), /refused/);
  await store.applyPlayedChange('alice', 1, 's1', true, Date.now(), await store.nextWatchRevision());
  assert.equal((await online()).position, 29);
  assert.equal(await position(original), 29);
  assert.equal(await position(alternate), 4);
  assert.deepEqual(await removed(), { ...historical, revision: originalRevision });
  accept = true;
  await hub.setPlayed('alice', 's1', true);
  assert.equal((await online()).position, 0);
  assert.equal(await position(original), 0);
  assert.equal(await position(alternate), 0);
  assert.equal(await position(otherSeason), 4);
  assert.equal((await removed())?.played, true);
  assert.equal((await removed())?.synced, true);
  assert.equal(await store.getWatchProgress('alice', 'first', 'other-file'), null);
  assert.equal((await store.getWatchProgress('alice', 'first', 'other-stream'))?.played, true);
  await hub.setPlayed('alice', 'show', false);
  assert.equal((await store.getWatchProgress('alice', 'first', 'other-stream'))?.played, false);
  assert.equal((await removed())?.positionSeconds, 57);
  assert.equal((await removed())?.synced, false);
  assert.equal(await position(otherSeason), 0);
  assert.equal(await position(otherAccount), 4);
});

test('a recording in a library queue neither resumes nor replaces a private offline checkpoint', async t => {
  const { store } = await fixture(t);
  const { main, client } = sampleEdition();
  const prior = { slotId: 'alice', itemId: main.id, mediaSourceId: main.versionId,
    updatedAt: Date.now() - 15000, positionSeconds: 42, durationSeconds: 100, played: false, synced: false };
  await store.upsertWatchProgress(prior);
  const checkpoint = () => store.getWatchProgress('alice', main.id, main.versionId);
  const saved = await checkpoint();
  assert.equal(saved?.positionSeconds, 42);
  for (const id of ['alice', 'bob']) await store.scopedPluginStorage('fixture', id).set('user', id);
  const plugin: SourcePlugin = {
    manifest: { id: 'fixture', name: 'Source', version: '1.0.0', slot: 'source', entry: 'source.mjs',
      sourceCapabilities: ['playback', 'offlineDownload'] },
    async connect() { throw Error('Unexpected sign-in'); },
    async restore({ storage }) {
      const userId = await storage.get('user');
      assert.ok(userId);
      return { userId, serverId: 'same-server', serverName: 'Server', accountKind: 'user', playable: true,
        async details() { return { ...main, growingRecording: true }; },
        async openDownload() { throw Error('Recording is not a finished file'); },
        async prepare(_id, _position, _supported, _useDecoder, options) {
          return { id: 'view', mediaSourceId: main.versionId, url: 'https://media.example/view', hasAudio: true,
            audioIndices: [1], audioTracks: [{ index: 1 }], subtitleIndices: [], externalSubtitles: [],
            playMethod: 'DirectPlay', isHls: false, ...(!options?.growingRecording && { isLive: true as const }),
            qualities: [], selectedQualityId: 'auto' };
        },
        async update() {}, async signOut() {} };
    },
  };
  const hub = createLibraryHub([plugin], '1', { mediaStore: store });
  t.after(() => hub.close());
  await hub.restorePersistedState();
  const detail = await hub.details(main.id, undefined, 'alice');
  assert.equal(detail.position, 0);
  assert.equal(downloadableEdition(detail), undefined);
  assert.equal(detail.canSetPlayed, false);
  assert.deepEqual(await videoPlan(client, detail, 42, true),
    [{ role: 'main', id: main.id, version: main.versionId, position: 0 }]);
  // Either a known growing file or a live source discovered during
  // negotiation must protect the local position, even with a finite clock.
  for (const growingRecording of [true, false]) {
    const stream = await hub.prepare(main.id, 0, [], true, { slotId: 'alice', watchItem: detail, growingRecording });
    await hub.update(stream.id, 'start', 0, false);
    await hub.update(stream.id, 'stop', 100, true, undefined, true, 100);
    assert.deepEqual(await checkpoint(), saved);
  }
});

test('a remaining tail blocks a different middle file, including late claims in another window', async t => {
  const { worker } = await fixture(t);
  const { client, selection, card } = sampleEdition();
  const before = await planDownloads(client, selection, () => true);
  const after = await planDownloads({ ...client, videoExtras: async () => ({
    entries: [card('replacement'), card('third')], start: 0, total: 2, next: null,
  }) }, selection, () => true);
  const tail = before[2]!;
  assert.notEqual(after[2]!.part!.sequence, tail.part!.sequence);
  assert.equal(followsDownload(after[1]!, tail), false);
  await worker().start(tail, async () => full('original'), tail);
  const remaining = await worker().list('alice');
  assert.throws(() => missingDownloads(after, remaining), /parts/);
  assert.deepEqual(missingDownloads(before, remaining), before.slice(0, 2));
  for (const candidate of [after[0]!, after[1]!, { ...before[0]!, part: undefined }]) {
    await assert.rejects(worker().start(candidate, async () => assert.fail('conflicting plan opened'), candidate), /parts/);
  }
  await worker().start(before[0]!, async () => full('head'), before[0]!);
  assert.equal((await worker().list('alice')).length, 2);
});

test('one offline edition follows all ordered pages, stores only file keys and repairs only absent members', async t => {
  const { worker } = await fixture(t);
  const { client, selection, main, movie, card } = sampleEdition();
  const files = await planDownloads(client, selection, () => true);
  assert.deepEqual(files.map(item => [item.part?.number, item.part?.count, item.versionId, item.mediaSourceId]), [
    [1, 3, 'first-file', 'first-stream'], [2, 3, 'second-file', 'second-stream'], [3, 3, 'third-file', 'third-stream'],
  ]);
  assert.doesNotMatch(JSON.stringify(files), /private|token|actor|partCount/i);
  const [first, second, third] = [files[0]!, files[1]!, files[2]!] as const;
  assert.ok(followsDownload(first, second));
  assert.equal(followsDownload(first, third), false);
  assert.equal(followsDownload(first, { ...second, slotId: 'bob' }), false);
  assert.equal(followsDownload(first, { ...second, mediaSourceId: 'alternate' }), false);
  assert.equal(followsDownload(first, { ...second, part: { ...second.part!, root: { itemId: 'first', versionId: 'other' } } }), false);
  const save = async (item: DownloadItem) => worker().start(item, async () => full(item.versionId), item);
  await save(first);
  await save(third);
  const incomplete = await worker().list('alice');
  assert.equal(downloadRepairs(incomplete).length, 1);
  assert.deepEqual(missingDownloads(files, incomplete), [second]);
  assert.ok(downloadSequence(incomplete.find(row => row.item.itemId === first.itemId)!, incomplete).incomplete);
  await save(second);
  await worker().savePosition((await worker().open(second)).item, 27, 100, false);
  const opened = await Promise.all(files.map(file => worker().open(file)));
  assert.deepEqual(opened.map(row => row.item.position), [4, 27, 4]);
  assert.deepEqual(await Promise.all(opened.map(row => row.file.text())), files.map(item => item.versionId));
  assert.ok(followsDownload(opened[1]!.item, opened[2]!.item));
  const ready = await worker().list('alice');
  assert.deepEqual(missingDownloads(files, ready), []);
  assert.deepEqual(downloadRepairs(ready), []);
  const withoutHead = ready.filter(entry => entry.item.itemId !== first.itemId);
  const repairs = downloadRepairs(withoutHead);
  assert.equal(repairs.length, 1);
  assert.deepEqual(repairs[0], { ...first.part!.root, slotId: 'alice', title: second.title,
    edition: second.edition, repair: true, partCount: 3, retained: [2, 3].map(number => ({ number,
      revision: withoutHead.find(entry => entry.item.part?.number === number)!.revision })) });
  const started: DownloadItem[] = [];
  const repair = (entries: typeof ready) => saveEdition(client, repairs[0]!, () => true,
    async () => entries, async file => { started.push(file); });
  const changed = withoutHead.map(entry => ({ ...entry, item: { ...entry.item, itemId: 'obsolete-' + entry.item.itemId } }));
  await assert.rejects(repair(changed), /parts/);
  await assert.rejects(repair([]), /parts/);
  await assert.rejects(repair(withoutHead.map(entry => ({ ...entry, item: { ...entry.item, slotId: 'bob' } }))), /parts/);
  await assert.rejects(repair(withoutHead.slice(1)), /download-changed/);
  await assert.rejects(repair(withoutHead.map(entry => ({ ...entry, revision: entry.revision + '-replaced' }))), /download-changed/);
  assert.deepEqual(started, []);
  await repair(withoutHead);
  assert.deepEqual(started, [first]);
  const head = ready.find(row => row.item.itemId === first.itemId)!;
  assert.deepEqual(downloadSequence(head, ready), { entry: head, incomplete: false });
  const stale = { ...first, part: { ...first.part!, next: { itemId: 'other', versionId: 'other' } } };
  assert.throws(() => missingDownloads([stale], ready), /parts/);
  await assert.rejects(save(stale), /parts/);
  await assert.rejects(planDownloads({ ...client, videoExtras: async () => ({
    entries: [card('second'), card('second')], next: null,
  }) }, selection, () => true), /parts/);
  await assert.rejects(planDownloads({ ...client, details: async id => id === main.id ? main
    : { ...movie(id), protectedContent: true } }, selection, () => true), /forbidden/);
  await assert.rejects(planDownloads({ ...client, details: async id => id === main.id ? main
    : { ...movie(id), slotId: 'bob' } }, selection, () => true), /unsupported/);
});

test('resuming a saved original uses its stored playback source across workers', async t => {
  const { store, worker } = await fixture(t);
  const copy = { ...item, versionId: 'original', mediaSourceId: 'stream' };
  await worker().start(copy, async () => full('original bytes'), copy);
  const key = { slotId: copy.slotId, itemId: copy.itemId, versionId: copy.versionId };
  const opened = (await worker().open(key)).item;
  await worker().savePosition(opened, 17, 100, false);
  assert.equal((await worker().open(key)).item.position, 17);
  assert.equal((await store.getWatchProgress(copy.slotId, copy.itemId, 'stream'))?.positionSeconds, 17);
  assert.equal(await store.getWatchProgress(copy.slotId, copy.itemId, 'original'), null);
  await worker().savePosition(opened, 96, 100, true);
  assert.equal((await worker().open(key)).item.position, 0);
  await worker().remove(key, opened.playbackRevision);
  const replacement = { ...copy, mediaSourceId: 'other-stream' };
  await worker().start(key, async () => full('new original'), replacement);
  await assert.rejects(worker().savePosition(opened, 22, 100, false), /download-changed/);
  assert.equal(await store.getWatchProgress(copy.slotId, copy.itemId, 'other-stream'), null);
  assert.equal((await store.getWatchProgress(copy.slotId, copy.itemId, 'stream'))?.played, true);
  const current = (await worker().open(key)).item;
  assert.notEqual(current.playbackRevision, opened.playbackRevision);
  await worker().savePosition(current, 31, 100, false);
  assert.equal((await store.getWatchProgress(copy.slotId, copy.itemId, 'other-stream'))?.positionSeconds, 31);
});

test('download rows, bytes and local playback positions stay with their account and edition through deletion and logout', async t => {
  const { store, chunks, worker } = await fixture(t);
  const downloads = worker(), anotherTab = worker();
  const bob = { ...item, slotId: 'bob' }, alternate = { ...item, versionId: 'alternate' };
  await Promise.all([downloads.start(item, async () => full('original'), item),
    downloads.start(bob, async () => full('different account'), bob),
    downloads.start(alternate, async () => full('different cut'), alternate)]);
  assert.equal((await anotherTab.list(item.slotId)).length, 2);
  assert.equal((await anotherTab.list(bob.slotId)).length, 1);
  const opened = (await anotherTab.open(item)).item;
  await anotherTab.savePosition(opened, 14, 100, false);
  assert.equal((await downloads.open(item)).item.position, 14);
  assert.equal((await downloads.open(bob)).item.position, 0);
  assert.equal((await downloads.open(alternate)).item.position, 0);
  assert.equal(await (await downloads.open(item)).file.text(), 'original');
  const list = await anotherTab.list(item.slotId);
  const originalCopy = list.find(entry => entry.item.versionId === item.versionId)!;
  const otherCopy = list.find(entry => entry.item.versionId === alternate.versionId)!;
  await assert.rejects(anotherTab.remove(alternate, originalCopy.revision), /download-changed/);
  await anotherTab.remove(alternate, otherCopy.revision);
  await assert.rejects(downloads.open(alternate), /missing/);
  assert.equal(await (await downloads.open(bob)).file.text(), 'different account');

  const partial = { ...item, versionId: 'partial' };
  const cancellation = Promise.withResolvers<void>();
  const task = downloads.start(partial, async () => new Response(new ReadableStream({
    start(controller) { controller.enqueue(new Uint8Array([0, 1, 2])); }, cancel() { cancellation.resolve(); },
  }), { headers: { ETag: '"partial"', 'Content-Length': '8' } }), partial);
  await waitForBytes(anotherTab, 3);
  await anotherTab.disconnect('alice', () => store.deleteConnectionSlot('alice'));
  await Promise.all([task, cancellation.promise]);
  assert.equal([...chunks.keys()].some(path => path.startsWith('alice/')), false);
  await assert.rejects(downloads.start(item, async () => { throw new Error('stale worker made a request'); }, item), /forbidden/);
  await assert.rejects(downloads.open(item), /forbidden/);
  await downloads.savePosition(opened, 20, 100, false);
  assert.equal(await store.getWatchProgress('alice', item.itemId, item.versionId), null);
  assert.equal(await (await downloads.open(bob)).file.text(), 'different account');
});

test('denied, truncated, quota-limited and evicted downloads remain recoverable and never play as complete', async t => {
  const { chunks, files, worker } = await fixture(t);
  const downloads = worker();
  await downloads.start(item, async () => new Response(null, { status: 403 }), item);
  assert.equal((await downloads.list('alice'))[0]?.error, 'forbidden');
  assert.equal(chunks.size, 0);
  const bad = full('abc');
  bad.headers.set('Content-Length', '8');
  await downloads.start(item, async () => bad, await revision(downloads));
  assert.equal((await downloads.list('alice'))[0]?.error, 'response');
  await assert.rejects(downloads.open(item), /missing/);

  const original = files.write;
  files.write = async () => { throw new DOMException('Full', 'QuotaExceededError'); };
  await downloads.start(item, async () => full('replacement', '"new"'), await revision(downloads));
  assert.equal((await downloads.list('alice'))[0]?.error, 'space');
  files.write = original;
  await downloads.start(item, async () => full('replacement', '"new"'), await revision(downloads));
  chunks.clear();
  await assert.rejects(downloads.open(item), /missing/);
  assert.equal((await downloads.list('alice'))[0]?.state, 'failed');
  await downloads.start(item, async ({ resume }) => { assert.equal(resume, undefined); return full('restored'); }, await revision(downloads));
  assert.equal(await (await downloads.open(item)).file.text(), 'restored');
});

test('a replacement that fails before its first writable block leaves the original prefix resumable after restart', async t => {
  const { worker } = await fixture(t);
  const modified = 'Sun, 06 Nov 1994 08:49:37 GMT';
  const partial = full('abc');
  partial.headers.set('Content-Length', '8');
  partial.headers.set('Last-Modified', modified);
  await worker().start(item, async () => partial, item);
  for (const mode of ['empty', 'interrupted', 'oversized', 'after-retry', 'after-cap']) {
    const downloads = worker();
    const attempts: (number | undefined)[] = [];
    await downloads.start(item, async ({ resume }) => {
      attempts.push(resume?.offset);
      if (mode === 'after-retry' && resume) return new Response(null, { status: 412 });
      if (mode === 'after-cap' && resume?.offset === 3) {
        const part = ranged('d', 3, 3, 8);
        part.headers.set('Last-Modified', modified);
        return part;
      }
      const headers = { 'Content-Type': 'video/mp4', ETag: '"second"' };
      if (mode === 'interrupted') return new Response(new ReadableStream({
        start(controller) { controller.error(new Error('interrupted')); },
      }), { headers: { ...headers, 'Content-Length': '20' } });
      if (mode === 'oversized') return new Response('bad', { headers: { ...headers, 'Content-Length': '1' } });
      return new Response('', { headers });
    }, await revision(downloads));
    assert.deepEqual(attempts, mode === 'after-retry' ? [3, undefined] : mode === 'after-cap' ? [3, 4] : [3]);
    const [saved] = await worker().list('alice');
    assert.equal(saved?.state, 'failed');
    assert.equal(saved.bytes, mode === 'after-cap' ? 4 : 3);
    assert.equal(saved.total, 8);
  }
  const reopened = worker();
  await reopened.start(item, async ({ resume }) => {
    assert.deepEqual(resume, { offset: 4, validator: '"first"' });
    const tail = ranged('efgh', 4, 7, 8);
    tail.headers.set('Last-Modified', modified);
    return tail;
  }, await revision(reopened));
  assert.equal(await (await reopened.open(item)).file.text(), 'abcdefgh');
});

test('a failed replacement write cannot bind new bytes to an old checkpoint of the same size', async t => {
  const { worker, files } = await fixture(t);
  const partial = full('abc');
  partial.headers.set('Content-Length', '8');
  const downloads = worker();
  await downloads.start(item, async () => partial, item);
  const write = files.write;
  files.write = async (...args) => {
    await write(...args);
    throw new Error('request');
  };
  await downloads.start(item, async () => full('XYZ', '"second"'), await revision(downloads));
  files.write = write;
  const reopened = worker();
  const [failed] = await reopened.list('alice');
  assert.equal(failed?.state, 'failed');
  assert.equal(failed.bytes, 0);
  await reopened.start(item, async ({ resume }) => {
    assert.equal(resume, undefined);
    return full('abcdefgh');
  }, await revision(reopened));
  assert.equal(await (await reopened.open(item)).file.text(), 'abcdefgh');
});

test('resume verifies strong validators, range boundaries, totals and body length, with at most one clean retry', async () => {
  const checkpoint = { bytes: 3, total: 8, validator: '"first"' };
  const signal = new AbortController().signal;
  const partial = (range: string, etag: string, length = '5') => new Response('defgh', { status: 206,
    headers: { ETag: etag, 'Content-Range': range, 'Content-Length': length, 'Content-Type': 'video/mp4' } });
  const valid = await openDownloadBody(async ({ resume }) => {
    assert.deepEqual(resume, { offset: 3, validator: '"first"' });
    return partial('bytes 3-7/8', '"first"');
  }, checkpoint, signal);
  assert.equal(valid.append, true);
  await valid.body.cancel();
  for (const bad of [partial('bytes 0-7/8', '"first"'), partial('bytes 3-7/8', '"changed"'),
    partial('bytes 3-7/8', 'W/"first"'), partial('bytes 3-8/9', '"first"'), partial('bytes 3-4/8', '"first"'),
    new Response(null, { status: 416, headers: { 'Content-Range': 'bytes */3' } })]) {
    const requests: SourceDownloadRequest[] = [];
    const restart = await openDownloadBody(async request => {
      requests.push(request);
      return request.resume ? bad : full('new-file', '"second"');
    }, checkpoint, signal);
    assert.equal(requests.length, 2);
    assert.equal(restart.append, false);
    assert.equal(restart.validator, '"second"');
    const writes: number[] = [];
    await writeDownloadBody(restart, { ...restart, bytes: 0 }, signal, async block => {
      assert.ok(block.length <= 3);
      writes.push(...block);
    }, 3);
    assert.equal(Buffer.from(writes).toString(), 'new-file');
  }
  const fresh = await openDownloadBody(async () => full('whole', 'W/"weak"'), checkpoint, signal);
  assert.equal(fresh.validator, null);
  assert.equal(fresh.append, false);
  await fresh.body.cancel();
  const modified = 'Tue, 01 Dec 2026 10:00:00 GMT', sent = 'Tue, 01 Dec 2026 10:02:00 GMT';
  const dated = await openDownloadBody(async ({ resume }) => {
    assert.equal(resume?.validator, modified);
    const response = partial('bytes 3-7/8', '"unused"');
    response.headers.delete('ETag');
    response.headers.set('Last-Modified', modified);
    response.headers.set('Date', sent);
    return response;
  }, { ...checkpoint, validator: modified }, signal);
  assert.equal(dated.append, true);
  await dated.body.cancel();
  await assert.rejects(openDownloadBody(async () => partial('bytes 3-7/8', '"first"', '4'), checkpoint, signal), /response/);
  await assert.rejects(openDownloadBody(async () => new Response('secret', { status: 403 }), checkpoint, signal), /forbidden/);
  await assert.rejects(openDownloadBody(async () => new Response('<html>Login</html>', { headers: { 'Content-Type': 'text/html' } }), checkpoint, signal), /response/);
});

test('full and resumed downloads reject playlists, encoded responses and ambiguous original metadata', async t => {
  for (const [name, value] of [
    ['Content-Type', 'application/vnd.apple.mpegurl'], ['Content-Type', 'application/dash+xml'],
    ['Content-Type', 'audio/x-scpls'], ['Content-Type', 'multipart/byteranges; boundary=a'],
    ['Content-Type', 'video/mp4; charset=UTF-8, text/html'], ['Content-Encoding', 'gzip'],
    ['Content-Type', 'video/mp4; codecs="avc1,mp4a", audio/mp4'], ['Content-Type', 'video/mp4; codecs="avc1,mp4a'],
    ['Last-Modified', 'Sun, 06 Nov 1994 08:49:37 GMT, Sun, 06 Nov 1994 08:49:38 GMT'],
  ] as const) {
    for (const bytes of [0, 3]) {
      const response = bytes ? ranged('defgh', 3, 7, 8) : full('abcdefgh');
      response.headers.set(name, value);
      await assert.rejects(openDownloadBody(async () => response, { bytes, total: 8, validator: '"first"' }, t.signal), /response/);
      assert.ok(response.bodyUsed);
    }
  }
  const ambiguous = full('bytes', '"one", "two"');
  await assert.rejects(openDownloadBody(async () => ambiguous, { bytes: 0, total: null, validator: null }, t.signal), /response/);
  const quoted = full('bytes');
  quoted.headers.set('Content-Type', 'video/mp4; codecs="avc1,mp4a"; note="a\\",audio/mp4"');
  const download = await openDownloadBody(async () => quoted, { bytes: 0, total: null, validator: null }, t.signal);
  assert.equal(download.contentType, 'video/mp4');
  await download.body.cancel();
});

test('pause and restart do not wait for a late open or a stalled transport cleanup', { timeout: 5000 }, async t => {
  const checkpoint = { bytes: 3, total: 8, validator: '"first"' };
  const cancelled = Promise.withResolvers<void>();
  const pending = Promise.withResolvers<Response>();
  const owner = new AbortController();
  const opened = openDownloadBody(() => pending.promise, checkpoint, owner.signal);
  owner.abort();
  await assert.rejects(opened, { name: 'AbortError' });
  pending.resolve(new Response(new ReadableStream({ cancel() { cancelled.resolve(); } })));
  await cancelled.promise;
  const stalled = () => new Promise<void>(() => {});
  const fresh = await openDownloadBody(async ({ resume }) => resume
    ? new Response(new ReadableStream({ cancel: stalled }), { status: 416 }) : full('new'), checkpoint, t.signal);
  assert.equal(fresh.append, false);
  await fresh.body.cancel();
  const broken = await openDownloadBody(async () => new Response(new ReadableStream({
    start(c) { c.enqueue(new Uint8Array(4)); }, cancel: stalled,
  }), { headers: { 'Content-Length': '3' } }), { bytes: 0, total: null, validator: null }, t.signal);
  await assert.rejects(writeDownloadBody(broken, { ...broken, bytes: 0 }, t.signal, async () => assert.fail('overflow')), /response/);
});

test('source-defined transformation metadata protects both streamed and native offline transfers', async t => {
  const { store } = await fixture(t);
  for (const id of ['alice', 'bob']) await store.scopedPluginStorage('fixture', id).set('session', id);
  const fields = { windowRange: 'X-Frame', rawBytes: 'X-Input', sourceTag: 'X-Tag', sourceModified: 'X-Time', storageOrigin: 'X-Storage',
    tracks: 'X-Tracks', layout: 'X-Map', delivery: 'X-Mode', retainedBytes: 'X-Kept', removedBytes: 'X-Cut', removedTracks: 'X-Dropped' };
  let response = full('data');
  const plugin: SourcePlugin = {
    manifest: { id: 'fixture', name: 'Fixture', version: '1.0.0', slot: 'source', entry: 'source.mjs',
      sourceCapabilities: ['playback', 'offlineDownload'] },
    async connect() { throw new Error('Unexpected sign-in'); },
    async restore({ storage }) {
      const userId = await storage.get('session');
      assert.ok(userId);
      return { userId, serverId: 'same-server', serverName: 'Server', playable: true, accountKind: 'user',
        downloadRangeHeaders: userId === 'alice' ? fields : { ...fields, rawBytes: 'Content-Length' },
        async openDownload() { return response; },
        async downloadSource() { return { url: 'https://media.example/original', headers: {} }; },
        async signOut() {} };
    },
  };
  const hub = createLibraryHub([plugin], '1', { mediaStore: store });
  t.after(() => hub.close());
  await hub.restorePersistedState();
  const open = (slot: string) => hub.openDownload(slot, 'movie', 'cut', { signal: t.signal });
  await assert.rejects(open('bob'), /response/);
  await assert.rejects(hub.downloadSource('bob', 'movie', 'cut'), /response/);
  assert.deepEqual((await hub.downloadSource('alice', 'movie', 'cut')).rangeHeaders, fields);
  for (const [key, name] of Object.entries(fields)) {
    if (key === 'delivery') continue;
    response = full('data');
    response.headers.set(name, key === 'removedBytes' ? '1' : '0');
    await assert.rejects(open('alice'), /response/);
    assert.ok(response.bodyUsed);
  }
  response = full('data');
  response.headers.set(fields.removedBytes, '000');
  response.headers.set(fields.delivery, 'direct');
  assert.equal(await (await open('alice')).text(), 'data');
  response = full('copy');
  response.headers.delete('ETag');
  response.headers.set(fields.storageOrigin, 'A'.repeat(43));
  const copy = await openDownloadBody(() => open('alice'), { bytes: 0, total: null, validator: null }, t.signal);
  assert.equal(copy.validator, null);
  assert.equal(await new Response(copy.body).text(), 'copy');
  for (const bad of ['B'.repeat(43), 'https://storage.example/file', 'A'.repeat(43) + ', ' + 'A'.repeat(43)]) {
    response = full('mixed');
    response.headers.set(fields.storageOrigin, bad);
    await assert.rejects(open('alice'), /response/);
    assert.ok(response.bodyUsed);
  }
});

function ranged(text: string, start: number, last: number, total: number, tag = '"first"') {
  return new Response(text, { status: 206, headers: {
    'Content-Range': 'bytes ' + start + '-' + last + '/' + total, ETag: tag, 'Content-Type': 'video/mp4',
  } });
}

test('capped resume ranges assemble one version, coalesce disk chunks and restart once if the version changes', async t => {
  const { worker, chunks } = await fixture(t);
  const downloads = worker();
  const cut = { ...item, mediaSourceId: 'original-stream' };
  for (const change of ['none', 'full', 'changed-tag', 'changed-size', 'misaligned']) {
    const saved = full('abc');
    saved.headers.set('Content-Length', '8');
    const identities: (string | undefined)[] = [];
    await downloads.start(item, async request => { identities.push(request.mediaSourceId); return saved; }, cut);
    const offsets: (number | undefined)[] = [];
    await downloads.start(item, async ({ resume, mediaSourceId }) => {
      identities.push(mediaSourceId);
      offsets.push(resume?.offset);
      if (!resume) return full('new', '"second"');
      assert.equal(resume.validator, '"first"');
      if (resume.offset === 3) {
        const piece = ranged('d', 3, 3, 8);
        piece.headers.set('Content-Length', '1');
        return piece;
      }
      if (resume.offset === 4) return ranged('ef', 4, 5, 8);
      assert.equal(resume.offset, 6);
      if (change === 'full') return full('new', '"second"');
      if (change === 'changed-tag') return ranged('gh', 6, 7, 8, '"second"');
      if (change === 'changed-size') return ranged('gh', 6, 7, 10);
      if (change === 'misaligned') return ranged('fg', 5, 6, 8);
      return ranged('gh', 6, 7, 8);
    }, await revision(downloads));
    assert.deepEqual(offsets, change === 'none' || change === 'full' ? [3, 4, 6] : [3, 4, 6, undefined]);
    assert.deepEqual(identities, Array(offsets.length + 1).fill(cut.mediaSourceId));
    assert.equal(await (await downloads.open(item)).file.text(), change === 'none' ? 'abcdefgh' : 'new');
    assert.equal(chunks.size, change === 'none' ? 3 : 1);
    await downloads.remove(item, (await downloads.list('alice'))[0]!.revision);
  }
});

test('a resumed download checks the tag and any known origin date, even when learned on a later range', async t => {
  const { worker } = await fixture(t);
  const modified = 'Sun, 06 Nov 1994 08:49:37 GMT';
  for (const late of [false, true]) for (const change of ['same', 'missing', 'changed']) {
    const saved = full('abc');
    saved.headers.set('Content-Length', '8');
    if (!late) saved.headers.set('Last-Modified', modified);
    await worker().start(item, async () => saved, item);
    const downloads = worker();
    const attempts: (number | undefined)[] = [];
    await downloads.start(item, async ({ resume }) => {
      attempts.push(resume?.offset);
      if (resume?.offset !== 3) throw Error('request');
      const piece = ranged('d', 3, 3, 8);
      piece.headers.set('Last-Modified', modified);
      return piece;
    }, await revision(downloads));
    assert.deepEqual([...attempts], [3, 4]);
    const reopened = worker();
    assert.equal((await reopened.list('alice'))[0]?.bytes, 4);
    await reopened.start(item, async ({ resume }) => {
      attempts.push(resume?.offset);
      if (!resume) return full('new');
      assert.equal(resume.validator, '"first"');
      const piece = ranged('efgh', 4, 7, 8);
      if (change !== 'missing') piece.headers.set('Last-Modified', change === 'same' ? modified : 'Sun, 06 Nov 1994 08:49:38 GMT');
      return piece;
    }, await revision(reopened));
    assert.deepEqual(attempts, change === 'same' ? [3, 4, 4] : [3, 4, 4, undefined]);
    assert.equal(await (await reopened.open(item)).file.text(), change === 'same' ? 'abcdefgh' : 'new');
    await reopened.remove(item, await revision(reopened));
  }
});

test('truncated or overlong ranges cannot publish an offline edition or request the next range', async t => {
  const { worker } = await fixture(t);
  const downloads = worker();
  for (const part of ['d', 'def']) {
    const saved = full('abc');
    saved.headers.set('Content-Length', '8');
    await downloads.start(item, async () => saved, item);
    const offsets: (number | undefined)[] = [];
    await downloads.start(item, async ({ resume }) => {
      offsets.push(resume?.offset);
      return ranged(part, 3, 4, 8);
    }, await revision(downloads));
    assert.deepEqual(offsets, [3]);
    assert.equal((await downloads.list('alice'))[0]?.error, 'response');
    await assert.rejects(downloads.open(item), /missing/);
    await downloads.remove(item, (await downloads.list('alice'))[0]!.revision);
  }
});

test('a late error after the last byte of a capped response keeps the previous durable offset', async t => {
  const { worker } = await fixture(t);
  const downloads = worker();
  for (const fault of ['surplus', 'disconnect']) {
    const saved = full('abc');
    saved.headers.set('Content-Length', '8');
    await downloads.start(item, async () => saved, item);
    let reads = 0;
    await downloads.start(item, async ({ resume }) => {
      assert.equal(resume?.offset, 3);
      return new Response(new ReadableStream<Uint8Array>({
        pull(controller) {
          if (++reads === 1) controller.enqueue(new TextEncoder().encode('de'));
          else if (reads === 2) controller.enqueue(new Uint8Array());
          else if (fault === 'disconnect') controller.error(new Error('request'));
          else { controller.enqueue(Uint8Array.of(0xff)); controller.close(); }
        },
      }, { highWaterMark: 0 }), { status: 206, headers: ranged('de', 3, 4, 8).headers });
    }, await revision(downloads));
    assert.equal(reads, 3);
    const [failed] = await downloads.list('alice');
    assert.equal(failed?.bytes, 3);
    assert.ok(failed?.error);
    await assert.rejects(downloads.open(item), /missing/);
    const offsets: number[] = [];
    await downloads.start(item, async ({ resume }) => {
      offsets.push(resume!.offset);
      return resume!.offset === 3 ? ranged('de', 3, 4, 8) : ranged('fgh', 5, 7, 8);
    }, await revision(downloads));
    assert.deepEqual(offsets, [3, 5]);
    assert.equal(await (await downloads.open(item)).file.text(), 'abcdefgh');
    await downloads.remove(item, (await downloads.list('alice'))[0]!.revision);
  }
});

test('cancellation stops a large network read between writes, including the last buffered block', async () => {
  for (const blockSize of [2, 5]) {
    const controller = new AbortController();
    const checkpoint = { bytes: 0, total: 5, validator: null };
    const body = await openDownloadBody(async () => full('large'), checkpoint, controller.signal);
    const writes: number[] = [];
    await assert.rejects(writeDownloadBody(body, checkpoint, controller.signal, async data => {
      writes.push(data.byteLength);
      controller.abort();
    }, blockSize), { name: 'AbortError' });
    assert.deepEqual(writes, [blockSize]);
    assert.equal(body.body.locked, false);
    await assert.rejects(openDownloadBody(async () => assert.fail('aborted before open'), checkpoint, controller.signal),
      { name: 'AbortError' });
  }
  const signal = new AbortController().signal;
  const checkpoint = { bytes: 0, total: 5, validator: null };
  const body = await openDownloadBody(async () => full('large'), checkpoint, signal);
  await assert.rejects(writeDownloadBody(body, checkpoint, signal, async () => assert.fail(), 0), RangeError);
  await body.body.cancel();
});

test('a different tab can stop a pending range, then resume only the durable prefix', async t => {
  const { worker } = await fixture(t);
  const downloads = worker(), another = worker();
  const saved = full('abc');
  saved.headers.set('Content-Length', '8');
  await downloads.start(item, async () => saved, item);
  const waiting = Promise.withResolvers<void>(), finish = Promise.withResolvers<void>();
  let cancelled = false;
  const previous = await revision(another);
  const active = downloads.start(item, async ({ resume }) => {
    if (resume?.offset === 3) return ranged('d', 3, 3, 8);
    if (resume?.offset === 4) return ranged('ef', 4, 5, 8);
    waiting.resolve();
    await finish.promise;
    return new Response(new ReadableStream({ cancel() { cancelled = true; } }), { status: 206,
      headers: { ETag: '"first"', 'Content-Range': 'bytes 6-7/8', 'Content-Type': 'video/mp4' } });
  }, previous);
  await waiting.promise;
  await assert.rejects(another.pause(item, previous), /download-changed/);
  assert.equal((await another.list('alice'))[0]?.state, 'downloading');
  await another.pause(item, await revision(another));
  finish.resolve();
  await active;
  assert.equal(cancelled, true);
  const [entry] = await downloads.list('alice');
  assert.equal(entry?.state, 'paused');
  assert.equal(entry?.bytes, 4);
  let requests = 0;
  const unexpected = async () => { requests++; return full('unexpected'); };
  await assert.rejects(another.start(item, unexpected, previous), /download-changed/);
  await another.start(item, unexpected, item);
  assert.equal(requests, 0);
  assert.equal(await revision(downloads), entry!.revision);
  await another.start(item, async ({ resume }) => {
    assert.deepEqual(resume, { offset: 4, validator: '"first"' });
    return ranged('efgh', 4, 7, 8);
  }, await revision(another));
  assert.equal(await (await downloads.open(item)).file.text(), 'abcdefgh');
});

test('a full response replaces every old byte after an unvalidated or changed partial download', async t => {
  const { worker } = await fixture(t);
  const downloads = worker();
  for (const validator of [null, 'W/"weak"', '"old"']) {
    const partial = full('old');
    partial.headers.set('Content-Length', '11');
    if (validator) partial.headers.set('ETag', validator);
    else partial.headers.delete('ETag');
    await downloads.start(item, async () => partial, item);
    const partialEntry = (await downloads.list('alice'))[0]!;
    assert.equal(partialEntry.bytes, 3);
    const requests: SourceDownloadRequest[] = [];
    await downloads.start(item, async request => {
      requests.push(request);
      return new Response('replacement', { headers: { ETag: '"new"', 'Content-Type': 'video/mp4' } });
    }, await revision(downloads));
    assert.deepEqual(requests.map(request => request.resume), [validator === '"old"' ? { offset: 3, validator } : undefined]);
    const [entry] = await downloads.list('alice');
    assert.equal(entry?.total, 11);
    assert.equal(await (await downloads.open(item)).file.text(), 'replacement');
    await assert.rejects(downloads.remove(item, partialEntry.revision), /download-changed/);
    await downloads.remove(item, entry!.revision);
  }
});

test('revoking account access pauses its writers in all tabs without discarding completed editions', { timeout: 12000 }, async t => {
  const { store, worker } = await fixture(t);
  const writer = worker(), controls = worker();
  for (const id of ['alice', 'bob']) await store.scopedPluginStorage('fixture', id).set('session', id);
  let revoked = false;
  const plugin: SourcePlugin = {
    manifest: { id: 'fixture', name: 'Downloads', version: '1.0.0', slot: 'source',
      sourceCapabilities: ['playback', 'offlineDownload'] },
    async connect() { throw Error('unexpected login'); },
    async restore({ storage }) {
      const userId = await storage.get('session');
      assert.ok(userId);
      return { userId, serverId: 'same-server', serverName: 'Server', accountKind: 'user', playable: true,
        async openDownload() { return full('loaded'); },
        async reviewAccess() {
          if (revoked && userId === 'alice') throw Error('unauthorized');
          return { reload: false };
        },
        async signOut() { assert.fail('Revocation must not log another client out'); } };
    },
  };
  const hub = createLibraryHub([plugin], '1', { mediaStore: store, pauseDownloads: id => controls.pauseAccount(id) });
  t.after(() => hub.close());
  await hub.restorePersistedState();
  const finished = { ...item, versionId: 'finished' }, other = { ...item, slotId: 'bob' };
  await writer.start(finished, async () => full('local'), finished);
  let cancelled = false;
  const active = writer.start(item, async () => new Response(new ReadableStream({
    start(output) { output.enqueue(new TextEncoder().encode('ab')); },
    cancel() { cancelled = true; },
  }), { headers: { ETag: '"first"', 'Content-Length': '8' } }), item);
  const started = Promise.withResolvers<AbortSignal>(), finish = Promise.withResolvers<void>();
  const independent = writer.start(other, async ({ signal }) => {
    started.resolve(signal);
    await finish.promise;
    return full('other');
  }, other);
  try {
    const signal = await started.promise;
    await waitForBytes(controls, 2);
    assert.equal(await hub.refreshAccess('alice'), false);
    assert.equal(cancelled, false);
    revoked = true;
    assert.equal(await hub.refreshAccess('alice'), true);
    await active;
    assert.equal(cancelled, true);
    assert.equal(signal.aborted, false);
    const entry = (await writer.list('alice')).find(row => row.item.versionId === item.versionId);
    assert.equal(entry?.state, 'paused');
    assert.equal(entry?.bytes, 2);
    assert.equal(await (await controls.open(finished)).file.text(), 'local');
    await assert.rejects(hub.openDownload('alice', item.itemId, item.versionId, { signal }), /unauthorized/);
  } finally { finish.resolve(); }
  await independent;
  assert.equal(await (await controls.open(other)).file.text(), 'other');
  revoked = false;
  await hub.restorePersistedState();
  await controls.start(item, async ({ resume }) => {
    assert.deepEqual(resume, { offset: 2, validator: '"first"' });
    return ranged('cdefgh', 2, 7, 8);
  }, await revision(controls));
  assert.equal(await (await writer.open(item)).file.text(), 'abcdefgh');
});

test('native editions wait for a free transfer before obtaining the next URL and can be interrupted while waiting', { timeout: 5000 }, async t => {
  const { client, selection } = sampleEdition();
  const firstTwo = Promise.withResolvers<void>(), last = Promise.withResolvers<void>();
  const pending = new Map<string, () => void>();
  const requested: string[] = [];
  const manager = await nativeDownloads(async <T>(command: NativeTransferCommand): Promise<T> => {
    if (command.operation === 'available') return true as T;
    if (command.operation === 'start') return command.key.itemId as T;
    if (command.operation === 'wait') {
      const task = Promise.withResolvers<void>();
      pending.set(command.owner, task.resolve);
      if (command.owner === 'third') last.resolve();
      else if (pending.size === 2) firstTwo.resolve();
      await task.promise;
      pending.delete(command.owner);
    }
    if (command.operation === 'pauseAccount') for (const stop of pending.values()) stop();
    return undefined as T;
  });
  assert.ok(manager);
  t.after(() => manager.close());
  const download = saveEdition(client, selection, () => true, async () => [], async file => {
    requested.push(file.itemId);
    await manager.start(file, { url: 'https://media.test/' + file.itemId, headers: {} }, file);
  });
  await firstTwo.promise;
  assert.deepEqual(requested, ['first', 'second']);
  pending.get('second')!();
  await last.promise;
  assert.deepEqual(requested, ['first', 'second', 'third']);
  assert.deepEqual([...pending.keys()], ['first', 'third']);
  await manager.pauseAccount('alice');
  await download;
  assert.equal(pending.size, 0);
});

test('native resume resolves the saved stream from the selected revision without trusting row metadata', async t => {
  const manager = await nativeDownloads(async <T>(command: NativeTransferCommand): Promise<T> => {
    if (command.operation === 'available') return true as T;
    assert.equal(command.operation, 'resumeSource');
    assert.deepEqual(command.key, { slotId: 'alice', itemId: 'movie', versionId: 'cut' });
    if (command.expected !== 'current') throw Error('download-changed');
    return 'original-stream' as T;
  });
  assert.ok(manager);
  t.after(() => manager.close());
  const stale = { ...item, mediaSourceId: 'other' };
  await assert.rejects(manager.resumeSource(stale, 'old'), /download-changed/);
  assert.equal(await manager.resumeSource(stale, 'current'), 'original-stream');
});

test('native transfer withdrawal waits only for the affected account to claim its tasks', { timeout: 5000 }, async t => {
  const alice = Promise.withResolvers<void>(), bob = Promise.withResolvers<void>();
  const calls: string[] = [];
  const manager = await nativeDownloads(async <T>(command: NativeTransferCommand): Promise<T> => {
    if (command.operation === 'available') return true as T;
    if (command.operation === 'start') {
      await (command.key.slotId === 'alice' ? alice : bob).promise;
      calls.push('claim/' + command.key.slotId);
    }
    if (command.operation === 'pauseAccount') calls.push('pause/' + command.slotId);
    return undefined as T;
  });
  assert.ok(manager);
  t.after(() => manager.close());
  const source = { url: 'https://media.test/download', headers: {} };
  const a = manager.start(item, source, item), b = manager.start({ ...item, slotId: 'bob' }, source, 'current');
  const paused = manager.pauseAccount('alice');
  await Promise.resolve();
  assert.deepEqual([...calls], []);
  alice.resolve();
  try {
    await Promise.all([a, paused]);
    assert.deepEqual([...calls], ['claim/alice', 'pause/alice']);
  } finally { bob.resolve(); await b; }
});

test('cancelling an active transfer in another tab removes its checkpoint and a stale writer cannot recreate it', async t => {
  const { chunks, worker } = await fixture(t);
  const writer = worker(), controls = worker();
  const task = writer.start(item, async () => new Response(new ReadableStream({
    start(controller) { controller.enqueue(new Uint8Array([5, 6])); },
  }), { headers: { ETag: '"v1"', 'Content-Length': '8' } }), item);
  await waitForBytes(controls, 2);
  let duplicateRequests = 0;
  await controls.start(item, async () => { duplicateRequests++; return full('duplicate'); }, item);
  assert.equal(duplicateRequests, 0);
  const pending = (await controls.list('alice'))[0]!;
  await controls.remove(item, pending.revision);
  await task;
  assert.deepEqual(await writer.list('alice'), []);
  assert.equal(chunks.size, 0);
  await controls.start(item, async ({ resume }) => { assert.equal(resume, undefined); return full('after cancel'); }, item);
  await assert.rejects(controls.remove(item, pending.revision), /download-changed/);
  assert.equal(await (await writer.open(item)).file.text(), 'after cancel');
});

test('a late inspection in another tab cannot invalidate a repaired original or reuse its old removal approval', { timeout: 5000 }, async t => {
  const { files, chunks, worker } = await fixture(t);
  const entered = Promise.withResolvers<void>(), finish = Promise.withResolvers<void>();
  const writer = worker();
  files.verify = async () => {
    entered.resolve();
    await finish.promise;
    throw Error('missing');
  };
  const inspector = worker();
  await writer.start(item, async () => full('original'), item);
  const [before] = await writer.list('alice');
  assert.ok(before?.state === 'ready');
  chunks.clear();
  const inspection = inspector.verify('alice', () => true);
  await entered.promise;
  try {
    await assert.rejects(writer.open(item), /missing/);
    await writer.start(item, async () => full('replaced'), await revision(writer));
    assert.equal((await writer.list('alice'))[0]?.state, 'ready');
  } finally { finish.resolve(); }
  await inspection;
  await assert.rejects(inspector.remove(item, before.revision), /download-changed/);
  await assert.rejects(inspector.open(item, before.revision), /download-changed/);
  assert.equal(await (await inspector.open(item, await revision(inspector))).file.text(), 'replaced');
  let allowed = true;
  const checking = inspector.verify('alice', () => allowed);
  allowed = false;
  await checking;
  assert.equal((await writer.list('alice'))[0]?.state, 'ready');
});

test('a saved original survives a decoder installation failure and retries locally with zero media requests', async t => {
  const { worker } = await fixture(t);
  const first = worker(async () => { throw new Error('decoder'); });
  await first.start(item, async () => full('original'), item);
  const [entry] = await first.list('alice');
  assert.equal(entry?.error, 'decoder');
  assert.equal(entry?.bytes, 8);
  const retry = worker(async file => { assert.equal(await file.text(), 'original'); });
  let requests = 0;
  await retry.start(item, async () => { requests++; return full('replacement'); }, await revision(retry));
  assert.equal(requests, 0);
  assert.equal(await (await first.open(item)).file.text(), 'original');
});

test('a failed OPFS unlink cannot keep a logged-out account alive, and the next open reclaims its directory', async t => {
  const { chunks, files, store, worker } = await fixture(t);
  const downloads = worker(), bob = { ...item, slotId: 'bob' };
  await downloads.start(item, async () => full('original'), item);
  await downloads.start(bob, async () => full('other account'), bob);
  const remove = files.remove;
  files.remove = async () => { throw new DOMException('Locked', 'InvalidStateError'); };
  await downloads.disconnect('alice', () => store.deleteConnectionSlot('alice'));
  await assert.rejects(downloads.open(item), /forbidden/);
  files.remove = remove;
  await worker().cleanDisconnectedSlots();
  assert.equal([...chunks.keys()].some(path => path.startsWith('alice/')), false);
  assert.equal(await (await downloads.open(bob)).file.text(), 'other account');
});

test('locking and unlocking a profile revokes pending media, directory, native URL and response reads for that profile only', async t => {
  const { store, worker } = await fixture(t);
  const downloads = worker();
  await downloads.start(item, async () => full('local copy'), item);
  for (const id of ['alice', 'bob']) await store.scopedPluginStorage('fixture', id).set('session', id);
  const entered = Promise.withResolvers<void>(), finish = Promise.withResolvers<void>();
  const cancelled = Promise.withResolvers<void>();
  let pending = 0;
  async function waitForLock() {
    if (++pending === 7) entered.resolve();
    await finish.promise;
  }
  const plugin: SourcePlugin = {
    manifest: { id: 'fixture', name: 'Fixture', version: '1.0.0', slot: 'source', entry: 'source.mjs',
      sourceCapabilities: ['playback', 'profileLock', 'offlineDownload'] },
    async connect() { throw new Error('Unexpected sign-in'); },
    async restore({ storage }) {
      const userId = await storage.get('session');
      assert.ok(userId);
      return { userId, serverId: 'same-server', serverName: 'Server', accountKind: 'user', playable: true,
        async profileLockEnabled() { return userId === 'alice'; },
        async setProfileLock() {},
        async verifyProfilePin(pin) { return pin === '7412' ? 'accepted' : 'rejected'; },
        async openDownload() {
          if (userId === 'bob') return full('bob');
          await waitForLock();
          return new Response(new ReadableStream({ cancel() { cancelled.resolve(); } }));
        },
        async downloadSource() {
          await waitForLock();
          return { url: 'https://media.example/original', headers: { Authorization: 'private' } };
        },
        async signOut() {} };
    },
  };
  const hub = createLibraryHub([plugin], '1', { mediaStore: store });
  t.after(() => hub.close());
  await hub.restorePersistedState();
  await assert.rejects(hub.readOffline('alice', async () => assert.fail('locked')), /forbidden/);
  assert.equal(await hub.unlockProfile('alice', '7412'), 'accepted');
  const { client, selection } = sampleEdition();
  const started: string[] = [];
  const stale = [
    hub.saveOfflinePosition(waitForLock(), 'alice', async () => assert.fail('queued position survived a lock'), true),
    hub.readOffline('alice', current => saveEdition(client, selection, current, async () => [], async file => {
      started.push(file.itemId);
      await waitForLock();
    })),
    hub.readOffline('alice', async () => { const opened = await downloads.open(item); await waitForLock(); return opened; }),
    hub.readOffline('alice', async () => { const entries = await downloads.list('alice'); await waitForLock(); return entries; }),
    hub.downloadSource('alice', 'movie', 'cut'),
    hub.openDownload('alice', 'movie', 'cut', { signal: t.signal }),
  ];
  const rejected = Promise.all(stale.map(read => assert.rejects(read, /forbidden/)));
  await entered.promise;
  await hub.lockProfiles();
  assert.equal(await (await hub.openDownload('bob', 'movie', 'cut', { signal: t.signal })).text(), 'bob');
  assert.equal(await hub.unlockProfile('alice', '7412'), 'accepted');
  finish.resolve();
  await rejected;
  await cancelled.promise;
  assert.deepEqual(started, ['first', 'second']);
  const restored = await hub.readOffline('alice', () => downloads.open(item));
  assert.equal(await restored.file.text(), 'local copy');
});

test('disconnected personal profiles can open local copies until a different tab revokes access', async t => {
  const { store, worker } = await fixture(t);
  const downloads = worker();
  await downloads.start(item, async () => full('offline'), item);
  const plugin: SourcePlugin = {
    manifest: { id: 'fixture', name: 'Fixture', version: '1.0.0', slot: 'source', entry: 'source.mjs',
      sourceCapabilities: ['playback', 'offlineDownload'] },
    async connect() { throw new Error('Unexpected sign-in'); },
    async restore() { throw new Error('No network'); },
  };
  const hub = createLibraryHub([plugin], '1', { mediaStore: store });
  t.after(() => hub.close());
  await hub.restorePersistedState();
  const opened = await hub.readOffline('alice', () => downloads.open(item));
  assert.equal(await opened.file.text(), 'offline');
  await assert.rejects(hub.readOffline('alice', async () => {
    const result = await downloads.list('alice');
    await store.setPluginEnabled('fixture', false);
    return result;
  }), /forbidden/);
  await store.setPluginEnabled('fixture', true);
  await assert.rejects(hub.readOffline('alice', async () => {
    const result = await downloads.open(item);
    await worker().disconnect('alice', () => store.deleteConnectionSlot('alice'));
    return result;
  }), /forbidden/);
  await assert.rejects(hub.readOffline('alice', async () => assert.fail('deleted account')), /forbidden/);
});

test('upgrading a saved download capability in another tab cannot restore a signed-out account or its credentials', async t => {
  const { store, worker } = await fixture(t);
  const alice = (await store.listConnectionSlots()).find(slot => slot.slotId === 'alice')!;
  await store.upsertConnectionSlot({ ...alice, capabilities: ['playback'] });
  for (const id of ['alice', 'bob']) await store.scopedPluginStorage('fixture', id).set('session', id);
  const restoring = Promise.withResolvers<void>(), finish = Promise.withResolvers<void>();
  const plugin: SourcePlugin = {
    manifest: { id: 'fixture', name: 'Fixture', version: '1.0.0', slot: 'source', entry: 'source.mjs',
      sourceCapabilities: ['playback', 'offlineDownload'] },
    async connect() { throw new Error('Unexpected sign-in'); },
    async restore({ storage }) {
      const userId = await storage.get('session');
      assert.ok(userId);
      if (userId === 'alice') {
        restoring.resolve();
        await finish.promise;
        await storage.set('session', userId);
      }
      return { userId, serverId: 'same-server', serverName: 'Server', playable: true,
        async openDownload(itemId, versionId) { return full([userId, itemId, versionId].join('/')); },
        async signOut() {} };
    },
  };
  const hub = createLibraryHub([plugin], '1', { mediaStore: store });
  const restored = hub.restorePersistedState();
  await restoring.promise;
  await worker().disconnect('alice', () => store.deleteConnectionSlot('alice'));
  finish.resolve();
  await restored;
  assert.equal(await store.scopedPluginStorage('fixture', 'alice').get('session'), null);
  assert.deepEqual((await store.listConnectionSlots()).map(slot => slot.slotId), ['bob']);
  assert.deepEqual((await hub.listSlots()).slots.map(slot => slot.slotId), ['bob']);
  const request = { signal: new AbortController().signal };
  await assert.rejects(hub.openDownload('alice', 'movie', 'cut', request), /unauthorized/);
  assert.equal(await (await hub.openDownload('bob', 'movie', 'cut', request)).text(), 'bob/movie/cut');
});
