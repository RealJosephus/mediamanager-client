import assert from 'node:assert/strict';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { createLibraryHub } from '../../../packages/app-state/src/library.ts';
import { connectSource, restoreSource } from '../../../packages/plugins/source-mediamanager/catalog.mjs';
import { ClientMediaStore, type SqlRow } from '../../../packages/sqlite-engine/src/index.ts';

test('TV book catalog, manifests, server ticks and SQLite resume use the originating account even for identical item IDs', async t => {
  const epub = '1'.repeat(32), comic = '2'.repeat(32), local = '3'.repeat(32);
  const user = (name: string) => name[0]!.repeat(32);
  let offline = false, rejected = 0, format = 'cbz';
  const calls: string[] = [], saves: unknown[] = [];
  const shelfStarted = Promise.withResolvers<void>(), shelfClosed = Promise.withResolvers<boolean>();
  const server = createServer(async (req, res) => {
    const url = new URL(req.url!, 'http://localhost'), parts = [];
    for await (const part of req) parts.push(part);
    const data = parts.length ? JSON.parse(Buffer.concat(parts).toString()) : {};
    const json = (status: number, value: unknown) => res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(value));
    if (url.pathname === '/Users/AuthenticateByName') {
      return json(200, { User: { Id: user(data.Username), Name: data.Username, Policy: { SyncPlayAccess: 'None' } },
        AccessToken: data.Username, ServerId: 'shared-library' });
    }
    const account = /Token="(alice|bob)"/.exec(req.headers.authorization ?? '')?.[1];
    if (!account) return json(403, {});
    calls.push(account + url.pathname);
    const base = '/Users/' + user(account) + '/Items';
    if (url.pathname === base && url.searchParams.get('IncludeItemTypes') === 'Book') {
      if (account === 'alice' && url.searchParams.get('SearchTerm') === 'pending') {
        res.once('close', () => shelfClosed.resolve(res.writableFinished));
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.write('{"Items":[');
        shelfStarted.resolve();
        return;
      }
      return json(200, { Items: [{ Type: 'Book', Name: account + ' book', Id: local }], TotalRecordCount: 1 });
    }
    if (url.pathname.startsWith(base + '/')) {
      const id = url.pathname.slice(base.length + 1);
      return json(200, { Id: id, Type: 'Book', Name: account + ' book', Path: id === epub ? 'title.epub' : 'pages.' + format,
        ReadingDirection: id === comic ? 'RTL' : 'unspecified', RunTimeTicks: id === local ? null : id === epub ? 10000000 : 40000, UserData: { PlaybackPositionTicks: 0 } });
    }
    if (req.method === 'POST' && url.pathname.startsWith('/UserItems/')) {
      if (offline) return json(503, {});
      if (rejected) return json(rejected, {});
      saves.push([account, url.pathname, data.PlaybackPositionTicks, data.Played]); return json(200, {});
    }
    return json(404, {});
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  const address = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
  const sqlite = new DatabaseSync(':memory:'); t.after(() => sqlite.close());
  sqlite.exec(await readFile(new URL('../../../packages/sqlite-engine/schema/schema.sql', import.meta.url), 'utf8'));
  const store = new ClientMediaStore({ query: (sql, params = []) => sqlite.prepare(sql).all(...params) as SqlRow[],
    run(sql, params = []) { sqlite.prepare(sql).run(...params); } });
  const manifest = JSON.parse(await readFile(new URL('../../../packages/plugins/source-mediamanager/manifest.json', import.meta.url), 'utf8'));
  const start = () => createLibraryHub([{ manifest, connect: connectSource, restore: restoreSource }], '1', { mediaStore: store });
  const hub = start();
  const connect = (username: string) => hub.connectSlot({ pluginId: manifest.id, deviceId: 'tv', values: { address, username, password: '' } });
  const a = await connect('alice'), b = await connect('bob');
  await hub.selectSlot(b.slotId);
  assert.equal((await hub.browseSlotBooks(a.slotId, '', 0)).entries[0]?.title, 'alice book');
  const before = calls.length;
  await assert.rejects(hub.browseSlotBooks('removed-slot', 'private search', 0));
  await assert.rejects(hub.browseBooks('private search', 0, 'removed-slot'), /forbidden/);
  assert.equal(calls.length, before);
  const first = await hub.bookManifest(epub, a.slotId);
  assert.equal(new URL(first.url).searchParams.get('ApiKey'), 'alice');
  const owner = new AbortController();
  const shelf = hub.browseSlotBooks(a.slotId, 'pending', 0, owner.signal);
  const deadline = new Promise<never>((_, reject) =>
    AbortSignal.timeout(10000).addEventListener('abort', () => reject(Error('Book shelf cancellation timed out'))));
  await Promise.race([shelfStarted.promise, deadline]);
  assert.equal((await hub.browseBooks('', 0, b.slotId)).entries[0]?.title, 'bob book');
  owner.abort(new Error('left shelf'));
  await assert.rejects(shelf, /left shelf/);
  assert.equal(await Promise.race([shelfClosed.promise, deadline]), false);
  assert.equal(first.signal.aborted, false);
  await hub.reportBookProgress(epub, { fraction: 0.375 }, a.slotId, first.readingId);
  const other = await hub.bookManifest(comic, b.slotId);
  await hub.reportBookProgress(comic, { page: 2, finished: true }, b.slotId, other.readingId);
  const initial = await hub.bookManifest(local, a.slotId);
  await hub.reportBookProgress(local, { page: 9 }, a.slotId, initial.readingId);
  const original = await hub.bookManifest(local, a.slotId);
  assert.equal(original.position, 9);
  assert.equal(first.signal.aborted, true);
  assert.equal(other.signal.aborted, false);
  const window = start(); await window.restorePersistedState();
  const concurrent = await window.bookManifest(local, a.slotId);
  await hub.reportBookProgress(local, { page: 2, finished: true }, a.slotId, original.readingId);
  await window.reportBookProgress(local, { page: 1 }, a.slotId, concurrent.readingId);
  await window.close();
  const current = await hub.bookManifest(comic, a.slotId);
  assert.equal(current.readingDirection, 'rtl');
  await assert.rejects(hub.reportBookProgress(comic, { page: 4 }, a.slotId, current.readingId), /response/);
  await assert.rejects(hub.reportBookProgress(comic, { page: 1, fraction: 0.3 }, a.slotId, current.readingId), /Invalid reading/);
  rejected = 400;
  await assert.rejects(hub.reportBookProgress(comic, { page: 2 }, a.slotId, current.readingId), /response/);
  rejected = 403;
  await assert.rejects(hub.reportBookProgress(comic, { page: 3 }, a.slotId, current.readingId), /forbidden/);
  assert.ok(current.signal.aborted);
  rejected = 0;
  const authorized = await hub.bookManifest(comic, a.slotId);
  assert.equal(authorized.pendingSync, undefined);
  assert.equal(authorized.position, 0);
  await assert.rejects(hub.reportBookProgress(comic, { page: 1 }, a.slotId, other.readingId), /forbidden/);
  await assert.rejects(hub.reportBookProgress(local, { page: 0 }, a.slotId, authorized.readingId), /forbidden/);
  await hub.setReadingDirection(comic, 'ltr', a.slotId, authorized.readingId);
  offline = true;
  await assert.rejects(hub.reportBookProgress(comic, { page: 3, finished: true }, a.slotId, authorized.readingId), /reader-local/);
  const localFile = '4'.repeat(64);
  await hub.saveLocalBook(localFile, { page: 8, finished: true });
  await hub.setReadingDirection(localFile, 'rtl');
  await hub.release();
  assert.ok(authorized.signal.aborted && other.signal.aborted);
  const restored = start(); await restored.restorePersistedState();
  const mine = await restored.bookManifest(local, a.slotId), theirs = await restored.bookManifest(local, b.slotId);
  assert.deepEqual([mine.position, mine.finished, theirs.position, theirs.finished], [1, true, 0, false]);
  format = 'pdf';
  const replacement = await restored.bookManifest(local, a.slotId);
  assert.equal(replacement.finished, false);
  assert.equal(replacement.position, 0);
  assert.equal((await restored.bookManifest(comic, a.slotId)).pendingSync, undefined);
  format = 'cbz';
  assert.deepEqual(saves, [['alice', '/UserItems/' + epub + '/UserData', 3750000, undefined],
    ['bob', '/UserItems/' + comic + '/UserData', 20000, true]]);
  const restoredComic = await restored.bookManifest(comic, a.slotId);
  assert.deepEqual([restoredComic.position, restoredComic.directionOverride, restoredComic.finished, restoredComic.pendingSync],
    [3, 'ltr', false, true]);
  assert.equal((await restored.bookManifest(comic, b.slotId)).directionOverride, undefined);
  assert.deepEqual(await restored.localBookState(localFile, 'cbz'), { position: 8, directionOverride: 'rtl', finished: true, pendingSync: false });
  offline = false;
  await restored.setReadingDirection(comic, undefined, a.slotId, restoredComic.readingId);
  await restored.reportBookProgress(comic, { page: 3 }, a.slotId, restoredComic.readingId);
  const synced = await restored.bookManifest(comic, a.slotId);
  assert.ok(restoredComic.signal.aborted);
  await assert.rejects(restored.reportBookProgress(comic, { page: 1 }, a.slotId, restoredComic.readingId), /forbidden/);
  await assert.rejects(restored.setReadingDirection(comic, 'rtl', a.slotId, restoredComic.readingId), /forbidden/);
  assert.equal(synced.pendingSync, undefined);
  assert.equal(synced.directionOverride, undefined);
  assert.deepEqual(saves.at(-1), ['alice', '/UserItems/' + comic + '/UserData', 30000, undefined]);
  await restored.release();
});
